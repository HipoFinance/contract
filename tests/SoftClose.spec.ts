import { compile } from '@ton/blueprint'
import {
    Blockchain,
    BlockchainTransaction,
    SandboxContract,
    SendMessageResult,
    TreasuryContract,
    createShardAccount,
} from '@ton/sandbox'
import { Address, Cell, Dictionary, beginCell, external, toNano } from '@ton/core'
import { readFileSync } from 'fs'
import {
    bodyOp,
    createNewStakeMsg,
    createVset,
    getElector,
    logTotalFees,
    revisionFee,
    setConfig,
    updateFeeConfig,
} from './helper'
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
import { Wallet } from '../wrappers/Wallet'
import { buildBlockchainLibraries, exportLibCode } from '../wrappers/Librarian'

// The soft close of the loan auction: docs/specs/2026-11-17-soft-close-four-hours.md. Rates are firm since
// docs/specs/2026-12-26-revision-fee-and-firm-rates.md: a revision may never lower its rate, and one in the last
// 15 minutes before the close must raise it by at least 1 GRAM per million.
// B = D - 14400, W = 900, D = participate_since from get_times.
const W = 900
const FOUR_HOURS = 14400
const NOT_ACCEPTING = 201 // err::not_accepting_loan_requests
const MIN_RAISE = 1000n // auction::min_raise, nanoGRAM per GRAM of loan

const ceilDivide = (a: bigint, b: bigint) => (a + b - 1n) / b
// The lowest seat fee on `loan` that keeps the rate of `oldSeatFee` on `oldLoan`
const sameRate = (oldSeatFee: bigint, oldLoan: bigint, loan: bigint) => ceilDivide(oldSeatFee * loan, oldLoan)
// The lowest seat fee on `loan` that raises that rate by the least a revision near the close must add
const leastRaise = (oldSeatFee: bigint, oldLoan: bigint, loan: bigint) =>
    ceilDivide(oldSeatFee * 1_000_000_000n * loan + MIN_RAISE * loan * oldLoan, 1_000_000_000n * oldLoan)

const TIMEOUT = 300000
jest.setTimeout(TIMEOUT)

describe('Soft Close', () => {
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
    }, TIMEOUT)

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
        // config 17's max_stake at 700,000 GRAM makes the stake ceiling T 700,000, so that the caps of
        // 750,000 and more in these tests stay caps of the borrower's own instead of being raised to T
        setConfig(
            blockchain,
            17n,
            beginCell()
                .storeCoins(toNano('300000'))
                .storeCoins(toNano('700000'))
                .storeCoins(toNano('75000000'))
                .storeUint(294912, 32)
                .endCell(),
        )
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
        await treasury.sendDeploy(deployer.getSender(), { value: '1' })
        await parent.sendDeploy(deployer.getSender(), { value: '1' })
        await treasury.sendSetParent(governor.getSender(), { value: '1', newParent: parent.address })

        fees = await treasury.getTreasuryFees(0n)

        await treasury.sendWithdrawSurplus(governor.getSender(), { value: '10', destination: governor.address })
        electorAddress = getElector(blockchain)
    }, TIMEOUT)

    // ---------------------------------------------------------------------------------------------
    // Helpers
    // ---------------------------------------------------------------------------------------------

    const idOf = (a: Address) => BigInt('0x' + a.hash.toString('hex'))
    const G = (gram: number | string) => toNano(gram)

    // request_sort_key, exactly as utils.fc computes it since the seat fee auction: the seat fee per GRAM,
    // floor(F * 2^48 / L), in the top 40 bits, then 2^80 minus the loan in 2^40 nanoGRAM units (smaller
    // loan higher). The reward share is no longer part of it.
    function keyOf(seatFee: bigint, loan: bigint) {
        const lr = loan >> 40n > 1n ? loan >> 40n : 1n
        return (((seatFee << 48n) / loan) << 80n) + ((1n << 80n) - lr)
    }
    const SHARE = 1799n // rewardShare the treasury is deployed with, snapshotted into every request

    interface Round {
        until1: bigint
        since1: bigint
        electedFor: bigint
        D: number
        B: number
        stakeHeldFor: bigint
        nextRoundUntil: bigint
    }

    // Pins the chain's clock, deposits `deposit` and opens the round the tests bid into.
    async function setup(deposit = '700000'): Promise<Round> {
        blockchain.now = Math.floor(Date.now() / 1000)
        const times0 = await treasury.getTimes()
        const electedFor = times0.nextRoundSince - times0.currentRoundSince
        const since1 = BigInt(blockchain.now)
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
        const times = await treasury.getTimes()
        const D = Number(times.participateSince)
        const round = {
            until1: times.nextRoundSince,
            since1,
            electedFor,
            D,
            B: D - FOUR_HOURS,
            stakeHeldFor: times.stakeHeldFor,
            nextRoundUntil: times.nextRoundUntil,
        }
        // the tests place requests relative to B, so B has to lie in the future
        expect(round.B - W - 10).toBeGreaterThan(blockchain.now)
        return round
    }

    // One request straight to request_loan at chain time `at`. `collateral` is what is sent on top of the
    // fee: a replacement that keeps its stake sends '0'.
    async function req(
        r: Round,
        name: string,
        loan: bigint,
        minPayment: bigint,
        at: number,
        opts: { collateral?: string; maxStake?: bigint } = {},
    ) {
        blockchain.now = at
        const borrower = await blockchain.treasury(name)
        const loanAddress = await treasury.getLoanAddress(borrower.address, r.until1)
        const collateral = opts.collateral ?? String(Number(minPayment / G(1)) + 1500)
        const value = toNano(collateral) + fees.requestLoanFee
        const result = await treasury.sendRequestLoanV2(borrower.getSender(), {
            value,
            roundSince: r.until1,
            loanAmount: loan,
            seatFee: minPayment,
            maxStake: opts.maxStake ?? 0n,
            newStakeMsg: await createNewStakeMsg(loanAddress, r.until1),
        })
        return { borrower, result, value }
    }

    function accepted(result: SendMessageResult, borrower: Address) {
        expect(result.transactions).toHaveTransaction({
            from: borrower,
            to: treasury.address,
            body: bodyOp(op.requestLoanV2),
            success: true,
        })
    }

    function expectRefused(result: SendMessageResult, borrower: Address) {
        expect(result.transactions).toHaveTransaction({
            from: borrower,
            to: treasury.address,
            body: bodyOp(op.requestLoanV2),
            success: false,
            exitCode: NOT_ACCEPTING,
        })
        expect(result.transactions).toHaveTransaction({ from: treasury.address, to: borrower, inMessageBounced: true })
    }

    async function storageHash() {
        const contract = await blockchain.getContract(treasury.address)
        const state = contract.account.account?.storage.state
        if (state?.type !== 'active' || state.state.data == null) throw new Error('treasury is not active')
        return state.state.data.hash().toString('hex')
    }

    // S: the open round keeps the close in its stake_held_until slot
    async function storedS(r: Round) {
        return Number((await treasury.getParticipation(r.until1)).stakeHeldUntil)
    }

    // Everything a refused request must leave alone: the whole stored state (participation cell
    // included) and the two counters, compared before and after.
    async function snapshotState() {
        const s = await treasury.getTreasuryState()
        return { hash: await storageHash(), stake: s.totalBorrowersStake, fees: s.totalRequestFees }
    }

    // Borrower names sorted by address, ascending, so a test can choose who holds the lower address.
    async function namesByAddress(count = 6) {
        const list: { name: string; id: bigint }[] = []
        for (let i = 0; i < count; i++) {
            const name = `sc${String(i)}`
            list.push({ name, id: idOf((await blockchain.treasury(name)).address) })
        }
        list.sort((a, b) => (a.id < b.id ? -1 : 1))
        return list.map((x) => x.name)
    }

    function getConfigCell(index: bigint): Cell {
        const dict = Dictionary.loadDirect(Dictionary.Keys.BigInt(32), Dictionary.Values.Cell(), blockchain.config)
        const cell = dict.get(index)
        if (cell == null) throw new Error(`no config ${String(index)}`)
        return cell
    }

    function setElectionsEndBefore(endBefore: bigint) {
        const s = getConfigCell(config.election).beginParse()
        const electedFor = s.loadUint(32)
        const startBefore = s.loadUint(32)
        s.loadUint(32)
        const heldFor = s.loadUint(32)
        setConfig(
            blockchain,
            config.election,
            beginCell()
                .storeUint(electedFor, 32)
                .storeUint(startBefore, 32)
                .storeUint(endBefore, 32)
                .storeUint(heldFor, 32)
                .endCell(),
        )
    }
    function getElectionsEndBefore() {
        const s = getConfigCell(config.election).beginParse()
        s.loadUint(32)
        s.loadUint(32)
        return BigInt(s.loadUint(32))
    }

    function setMaxValidators(n: number) {
        setConfig(
            blockchain,
            config.validators,
            beginCell().storeUint(n, 16).storeUint(n, 16).storeUint(n, 16).endCell(),
        )
    }

    // participate_in_election at chain time `at`, with the next round elected or not.
    async function participate(r: Round, at: number, elected = false) {
        blockchain.now = at
        setConfig(blockchain, config.nextValidators, elected ? createVset(r.until1, r.until1 + r.electedFor) : null)
        return treasury.sendParticipateInElection({ roundSince: r.until1 })
    }

    // The bids the revision tests share. X stands with the first and revises to the second at the exact price.
    const L0 = G(400000)
    const P0 = G(600)
    const L1 = G(300000)
    const P1 = G(450) // 450 * 400000 == 600 * 300000
    const early = (r: Round) => r.B - 1000 // before the extension zone, so S stays 0

    // ---------------------------------------------------------------------------------------------
    // Normal requests and the close
    // ---------------------------------------------------------------------------------------------

    it('should accept a request before the extension zone and leave S at 0', async () => {
        const r = await setup()
        expect((await treasury.getAuctionClose(r.until1)).status).toEqual(0n)
        const a = await req(r, 'a', L0, P0, r.B - W - 1)
        accepted(a.result, a.borrower.address)
        expect(await storedS(r)).toEqual(0)
        const close = await treasury.getAuctionClose(r.until1)
        expect([close.status, close.close, close.baseClose, close.participateSince]).toEqual([
            1n,
            BigInt(r.B),
            BigInt(r.B),
            BigInt(r.D),
        ])
    })

    it('should move S for a request in the zone, and again for one inside the new window', async () => {
        const r = await setup()
        const first = await req(r, 'first', L0, P0, r.B - 600)
        accepted(first.result, first.borrower.address)
        expect(await storedS(r)).toEqual(r.B + 300)
        const second = await req(r, 'second', L0, P0, r.B + 200)
        accepted(second.result, second.borrower.address)
        expect(await storedS(r)).toEqual(r.B + 1100)
        expect((await treasury.getAuctionClose(r.until1)).close).toEqual(BigInt(r.B + 1100))
    })

    it('should refuse a new borrower at t = E, return the value and leave the state byte-identical', async () => {
        const r = await setup()
        const a = await req(r, 'a', L0, P0, early(r))
        accepted(a.result, a.borrower.address)
        const before = await snapshotState()
        const late = await req(r, 'late', L0, P0, r.B) // E = B
        expectRefused(late.result, late.borrower.address)
        expect(late.result.transactions).toHaveTransaction({
            from: treasury.address,
            to: late.borrower.address,
            inMessageBounced: true,
            value: (v) => v != null && v > late.value - toNano('0.1'),
        })
        expect(await snapshotState()).toEqual(before)
    })

    it('should accept a new borrower one second before E', async () => {
        const r = await setup()
        const a = await req(r, 'a', L0, P0, early(r))
        accepted(a.result, a.borrower.address)
        const ok = await req(r, 'ok', L0, P0, r.B - 1)
        accepted(ok.result, ok.borrower.address)
        expect(await storedS(r)).toEqual(r.B - 1 + W)
    })

    it('should never lower S when D moves earlier, refuse requests after the new D, and never close before the new B when D moves later', async () => {
        const r = await setup()
        const a = await req(r, 'a', L0, P0, r.B - 600)
        accepted(a.result, a.borrower.address)
        const S = r.B + 300
        expect(await storedS(r)).toEqual(S)

        // D moves earlier, to 50 s below S
        const newD = S - 50
        setElectionsEndBefore(getElectionsEndBefore() + BigInt(r.D - newD))
        expect(Number((await treasury.getTimes()).participateSince)).toEqual(newD)
        // a zone request: t >= S - W, t < newD < S
        const b = await req(r, 'b', L0, P0, S - 100)
        accepted(b.result, b.borrower.address)
        expect(await storedS(r)).toEqual(S) // max(S, min(t + W, newD)) = S
        // after the new D every request is refused, though t < S
        const c = await req(r, 'c', L0, P0, newD)
        expectRefused(c.result, c.borrower.address)
        const d = await req(r, 'd', L0, P0, newD + 10)
        expectRefused(d.result, d.borrower.address)
        // and the standing borrower's replacement (still before S, so a normal one) is refused too
        const e = await req(r, 'a', L0, P0, newD + 10, { collateral: '0' })
        expectRefused(e.result, e.borrower.address)
        expect(await storedS(r)).toEqual(S)

        // D moves later (elections_end_before 0): E is never earlier than the new base close
        setElectionsEndBefore(0n)
        const times = await treasury.getTimes()
        const laterD = Number(times.participateSince)
        expect(laterD).toBeGreaterThan(r.D)
        const close = await treasury.getAuctionClose(r.until1)
        expect(close.baseClose).toEqual(BigInt(laterD - FOUR_HOURS))
        expect(close.close).toEqual(BigInt(laterD - FOUR_HOURS))
        expect(close.close).toBeGreaterThanOrEqual(BigInt(S))
        expect(close.participateSince).toEqual(BigInt(laterD))
    })

    it('should accept a new borrower between the old S and the new B after D moves later', async () => {
        const r = await setup()
        const a = await req(r, 'a', L0, P0, r.B - 600)
        accepted(a.result, a.borrower.address)
        const S = r.B + 300
        expect(await storedS(r)).toEqual(S)
        // D moves later, so the new base close lies well after S
        setElectionsEndBefore(0n)
        const laterD = Number((await treasury.getTimes()).participateSince)
        const laterB = laterD - FOUR_HOURS
        expect(laterB).toBeGreaterThan(S + 2 * W)
        const t = S + 100 // after the old S, long before the new B
        const b = await req(r, 'b', L0, P0, t)
        accepted(b.result, b.borrower.address)
        expect((await treasury.getLoanRequest(r.until1, b.borrower.address)).found).toBe(true)
        expect(await storedS(r)).toEqual(S) // not in the zone of the new close, so S stays
        expect((await treasury.getAuctionClose(r.until1)).close).toEqual(BigInt(laterB))
    })

    it('should move S for a request at exactly E - W and leave it for one a second earlier', async () => {
        const r = await setup()
        const a = await req(r, 'a', L0, P0, early(r))
        accepted(a.result, a.borrower.address)
        const book = blockchain.snapshot()

        const at = await req(r, 'at', L0, P0, r.B - W) // t = E - W
        accepted(at.result, at.borrower.address)
        expect(await storedS(r)).toEqual(r.B)

        await blockchain.loadFrom(book)
        setConfig(blockchain, config.currentValidators, createVset(r.since1, r.until1))
        const before = await req(r, 'before', L0, P0, r.B - W - 1)
        accepted(before.result, before.borrower.address)
        expect(await storedS(r)).toEqual(0)
    })

    it('should let a new request that evicts itself at once still move S', async () => {
        const r = await setup()
        setMaxValidators(1)
        const top = await req(r, 'top', L0, P0, early(r))
        accepted(top.result, top.borrower.address)
        // lowest key in the book: it is evicted at once
        const low = await req(r, 'low', L0, G(300), r.B - 600)
        accepted(low.result, low.borrower.address)
        expect((await treasury.getLoanRequest(r.until1, low.borrower.address)).found).toBe(false)
        expect((await treasury.getLoanRequest(r.until1, top.borrower.address)).found).toBe(true)
        expect((await treasury.getParticipation(r.until1)).size).toEqual(1n)
        expect(await storedS(r)).toEqual(r.B + 300)
    })

    it('should never push S past D under chained requests, make the climb cost fees and rate, and refuse a request and a revision at t = D', async () => {
        const r = await setup()
        const first = await req(r, 'chain', L0, P0, r.B - 600)
        accepted(first.result, first.borrower.address)
        const stakeBefore = (await treasury.getLoanRequest(r.until1, first.borrower.address)).stakeAmount
        let S = await storedS(r)
        expect(S).toEqual(r.B + 300)
        let steps = 0
        let seatFee = P0
        let attached = 0n
        while (S < r.D) {
            // each replacement lands one second before the current close, and raises by the least it must
            seatFee = leastRaise(seatFee, L0, L0)
            const next = await req(r, 'chain', L0, seatFee, S - 1, { collateral: '0' })
            accepted(next.result, next.borrower.address)
            attached += next.value
            const after = await storedS(r)
            expect(after).toBeGreaterThanOrEqual(S)
            expect(after).toBeLessThanOrEqual(r.D)
            expect(after).toEqual(Math.min(S - 1 + W, r.D))
            S = after
            steps++
            expect(steps).toBeLessThan(40)
        }
        expect(S).toEqual(r.D)
        expect(steps).toBeGreaterThanOrEqual(16)
        // what the revisions paid is what they attached less what became collateral
        const standing = await treasury.getLoanRequest(r.until1, first.borrower.address)
        const paid = attached - (standing.stakeAmount - stakeBefore)
        expect(paid).toBeGreaterThanOrEqual(15n * fees.requestLoanFee)
        // at least 16 GRAM per million GRAM lent more than the first bid
        expect(seatFee - P0).toBeGreaterThanOrEqual((G(16) * L0) / G(1000000))
        // the close is at D and cannot move, so one more raise pays only its gas
        const last = await req(r, 'chain', L0, leastRaise(seatFee, L0, L0), r.D - 1, { collateral: '0' })
        accepted(last.result, last.borrower.address)
        const after = await treasury.getLoanRequest(r.until1, first.borrower.address)
        expect(after.stakeAmount - standing.stakeAmount).toEqual(last.value - revisionFee(fees.requestLoanFee, 0))
        expect(await storedS(r)).toEqual(r.D)

        const before = await snapshotState()
        const newcomer = await req(r, 'newcomer', L0, P0, r.D)
        expectRefused(newcomer.result, newcomer.borrower.address)
        // a revision at t = D
        const revision = await req(r, 'chain', L0, G(700), r.D, { collateral: '0' })
        expectRefused(revision.result, revision.borrower.address)
        expect(await snapshotState()).toEqual(before)
    })

    it('should set S = D for the first request of an empty auction at D - 100', async () => {
        const r = await setup()
        const a = await req(r, 'a', L0, P0, r.D - 100)
        accepted(a.result, a.borrower.address)
        expect(await storedS(r)).toEqual(r.D)
        const b = await req(r, 'b', L0, P0, r.D)
        expectRefused(b.result, b.borrower.address)
    })

    it('should open a window for the first request of an empty auction after B', async () => {
        const r = await setup()
        const t1 = r.B + 3600
        const a = await req(r, 'a', L0, P0, t1)
        accepted(a.result, a.borrower.address)
        expect(await storedS(r)).toEqual(t1 + 900)
        const b = await req(r, 'b', L0, P0, t1 + 899)
        accepted(b.result, b.borrower.address)
        expect(await storedS(r)).toEqual(t1 + 1799)
        const before = await snapshotState()
        const c = await req(r, 'c', L0, P0, t1 + 1799)
        expectRefused(c.result, c.borrower.address)
        expect(await snapshotState()).toEqual(before)
    })

    // ---------------------------------------------------------------------------------------------
    // Revisions: the close ends every request (docs/specs/2026-12-14-close-ends-revisions-and-halter-min-loan.md)
    // ---------------------------------------------------------------------------------------------

    // The chained replacements of the test above, pushed until the close sits at D: the last window starts at D - W.
    // Returns the borrower and the seat fee it has climbed to, on a loan of L0.
    async function pushCloseToD(r: Round, name: string) {
        const first = await req(r, name, L0, P0, r.B - 600)
        accepted(first.result, first.borrower.address)
        let S = await storedS(r)
        let seatFee = P0
        while (S < r.D) {
            seatFee = leastRaise(seatFee, L0, L0)
            const next = await req(r, name, L0, seatFee, S - 1, { collateral: '0' })
            accepted(next.result, next.borrower.address)
            S = await storedS(r)
        }
        expect(S).toEqual(r.D)
        return { borrower: first.borrower, seatFee }
    }

    it('should refuse a revision after E with a smaller, an equal and a larger loan, and leave the state byte-identical', async () => {
        const r = await setup()
        const x = await req(r, 'x', L0, P0, early(r))
        accepted(x.result, x.borrower.address)
        const standing = await treasury.getLoanRequest(r.until1, x.borrower.address)
        const before = await snapshotState()
        const participation = await treasury.getParticipation(r.until1)
        for (const [at, loan, pay] of [
            [r.B, L1, P1], // smaller loan at the exact price
            [r.B + 10, L0, P0], // the same request
            [r.B + 3600, G(410000), G(615)], // larger loan at the exact price
            [r.D - 1, L1, P1], // just before participate_since
        ] as const) {
            const revision = await req(r, 'x', loan, pay, at, { collateral: '0' })
            expectRefused(revision.result, x.borrower.address)
            expect(revision.result.transactions).toHaveTransaction({
                from: treasury.address,
                to: x.borrower.address,
                inMessageBounced: true,
                value: (v) => v != null && v > revision.value - toNano('0.1'),
            })
            expect(await snapshotState()).toEqual(before)
            expect(await treasury.getLoanRequest(r.until1, x.borrower.address)).toEqual(standing)
            expect((await treasury.getParticipation(r.until1)).sorted?.has(keyOf(P0, L0))).toBe(
                participation.sorted?.has(keyOf(P0, L0)),
            )
        }
        expect(standing.loanAmount).toEqual(L0)
        expect(standing.seatFee).toEqual(P0)
    })

    it('should refuse a revision that is also a rate cut, a larger cap or a new stake after E, with 201 and no change', async () => {
        const r = await setup()
        const x = await req(r, 'x', L0, P0, early(r), { maxStake: G(750000) })
        accepted(x.result, x.borrower.address)
        const before = await snapshotState()
        for (const opts of [{ maxStake: G(760000) }, { maxStake: 0n }, { maxStake: G(750000), collateral: '1' }]) {
            const revision = await req(r, 'x', L0, G(599), r.B + 5, { collateral: '0', ...opts })
            expectRefused(revision.result, x.borrower.address)
        }
        expect(await snapshotState()).toEqual(before)
    })

    it('should move S for a revision in the zone, and leave it for a revision before the zone', async () => {
        const r = await setup()
        const x = await req(r, 'x', L0, P0, early(r))
        accepted(x.result, x.borrower.address)
        expect(await storedS(r)).toEqual(0)
        // a revision before the zone: S stays 0
        const before = await req(r, 'x', L0, G(610), r.B - W - 1, { collateral: '0' })
        accepted(before.result, x.borrower.address)
        expect(await storedS(r)).toEqual(0)
        // a revision in the zone, with a smaller loan (it is one second before the close)
        const seatFee = leastRaise(G(610), L0, L1)
        const zone = await req(r, 'x', L1, seatFee, r.B - 1, { collateral: '0' })
        accepted(zone.result, x.borrower.address)
        expect(await storedS(r)).toEqual(r.B - 1 + W)
        const request = await treasury.getLoanRequest(r.until1, x.borrower.address)
        expect([request.loanAmount, request.seatFee]).toEqual([L1, seatFee])
        expect((await treasury.getAuctionClose(r.until1)).close).toEqual(BigInt(r.B - 1 + W))
    })

    it('should hold a revision in the last window to its loan, and let a raise and a new bid land', async () => {
        const r = await setup()
        const { borrower: chain, seatFee } = await pushCloseToD(r, 'chain')
        const last = r.D - 100 // after D - W: the last window
        const standing = await treasury.getLoanRequest(r.until1, chain.address)
        const before = await snapshotState()
        // a smaller loan is refused there even at a much higher rate, by 1 nanoGRAM of loan too
        for (const loan of [L1, L0 - 1n]) {
            const smaller = await req(r, 'chain', loan, seatFee + G(100), last, { collateral: '100' })
            expectRefused(smaller.result, chain.address)
        }
        // the same request, and a new cap at the same rate
        for (const maxStake of [0n, G(760000)]) {
            const same = await req(r, 'chain', L0, seatFee, last, { collateral: '0', maxStake })
            expectRefused(same.result, chain.address)
        }
        expect(await snapshotState()).toEqual(before)
        expect(await treasury.getLoanRequest(r.until1, chain.address)).toEqual(standing)
        // the same loan and a larger one land with the raise, and S stays at D
        const up = await req(r, 'chain', L0, leastRaise(seatFee, L0, L0), last, { collateral: '0' })
        accepted(up.result, chain.address)
        const larger = await req(r, 'chain', G(410000), G(640), last + 1, { collateral: '0' })
        accepted(larger.result, chain.address)
        // the cap is not restricted there: a lower cap lands with a raise
        const capped = await req(r, 'chain', G(410000), G(645), last + 2, { collateral: '0', maxStake: G(700000) })
        accepted(capped.result, chain.address)
        // a new bid lands too, at any rate from the minimum, and the close stays at D
        const fresh = await req(r, 'fresh', L0, G(100), last + 4)
        accepted(fresh.result, fresh.borrower.address)
        expect(await storedS(r)).toEqual(r.D)
        expect((await treasury.getAuctionClose(r.until1)).close).toEqual(BigInt(r.D))
    })

    it('should take a smaller loan at D - 900 and refuse one a second later', async () => {
        const r = await setup()
        const x = await req(r, 'x', L0, P0, r.D - 901) // the first bid of an empty auction, so the close is D - 1
        accepted(x.result, x.borrower.address)
        const before = await req(r, 'x', L0 - 1n, G(610), r.D - W, { collateral: '0' })
        accepted(before.result, x.borrower.address)
        const after = await req(r, 'x', L0 - 2n, G(620), r.D - W + 1, { collateral: '0' })
        expectRefused(after.result, x.borrower.address)
    })

    // ---------------------------------------------------------------------------------------------
    // Firm rates (docs/specs/2026-12-26-revision-fee-and-firm-rates.md)
    // ---------------------------------------------------------------------------------------------

    it('should refuse a revision that lowers the exact rate, before the zone, in it and in the last window', async () => {
        const r = await setup()
        // an equal rate is accepted before the zone, with the same loan, a smaller and a larger one
        const x = await req(r, 'x', L0, P0, early(r))
        accepted(x.result, x.borrower.address)
        let loan = L0
        let seatFee = P0
        for (const nextLoan of [L0, L1, G(410000), L0 + 3n, L0]) {
            const nextSeatFee = sameRate(seatFee, loan, nextLoan)
            const before = await snapshotState()
            const cut = await req(r, 'x', nextLoan, nextSeatFee - 1n, early(r) + 2, { collateral: '0' })
            expectRefused(cut.result, x.borrower.address)
            expect(await snapshotState()).toEqual(before)
            const equal = await req(r, 'x', nextLoan, nextSeatFee, early(r) + 2, { collateral: '0' })
            accepted(equal.result, x.borrower.address)
            loan = nextLoan
            seatFee = nextSeatFee
        }
        // in the zone
        const zone = await snapshotState()
        const cut = await req(r, 'x', loan, seatFee - 1n, r.B - 600, { collateral: '0' })
        expectRefused(cut.result, x.borrower.address)
        expect(await snapshotState()).toEqual(zone)
        expect(await storedS(r)).toEqual(0) // a refused revision does not move the close
        // in the last window
        const { borrower: chain, seatFee: climbed } = await pushCloseToD(r, 'chain')
        const lastWindow = await snapshotState()
        const late = await req(r, 'chain', L0, climbed - 1n, r.D - 100, { collateral: '0' })
        expectRefused(late.result, chain.address)
        expect(await snapshotState()).toEqual(lastWindow)
    })

    it('should ask a revision in the zone for a raise of 1 GRAM per million, with the same, a smaller and a larger loan', async () => {
        const r = await setup()
        const x = await req(r, 'x', L0, P0, early(r))
        accepted(x.result, x.borrower.address)
        const book = blockchain.snapshot()
        // 1 GRAM per million on 400,000, 300,000 and 410,000 GRAM, from 1,500 GRAM per million
        for (const [loan, seatFee] of [
            [L0, G('600.4')],
            [L1, G('450.3')],
            [G(410000), G('615.41')],
        ] as const) {
            await blockchain.loadFrom(book)
            setConfig(blockchain, config.currentValidators, createVset(r.since1, r.until1))
            expect(leastRaise(P0, L0, loan)).toEqual(seatFee)
            const before = await snapshotState()
            for (const tooLow of [seatFee - 1n, sameRate(P0, L0, loan)]) {
                const refused = await req(r, 'x', loan, tooLow, r.B - W, { collateral: '0' })
                expectRefused(refused.result, x.borrower.address)
            }
            expect(await snapshotState()).toEqual(before)
            const raise = await req(r, 'x', loan, seatFee, r.B - W, { collateral: '0' })
            accepted(raise.result, x.borrower.address)
            const request = await treasury.getLoanRequest(r.until1, x.borrower.address)
            expect([request.loanAmount, request.seatFee]).toEqual([loan, seatFee])
        }
        // one second before the zone the same rate still lands
        await blockchain.loadFrom(book)
        setConfig(blockchain, config.currentValidators, createVset(r.since1, r.until1))
        const same = await req(r, 'x', L1, P1, r.B - W - 1, { collateral: '0' })
        accepted(same.result, x.borrower.address)
    })

    it('should charge a revision only its gas when participate_since moved before the stored close', async () => {
        const r = await setup()
        const a = await req(r, 'a', L0, P0, r.B - 600)
        accepted(a.result, a.borrower.address)
        const S = r.B + 300
        expect(await storedS(r)).toEqual(S)
        const newD = S - 50
        setElectionsEndBefore(getElectionsEndBefore() + BigInt(r.D - newD))
        expect(Number((await treasury.getTimes()).participateSince)).toEqual(newD)
        const old = await treasury.getLoanRequest(r.until1, a.borrower.address)
        // in the zone of S and in the last window of the new D: S stays, so no second is charged
        const raise = await req(r, 'a', L0, leastRaise(P0, L0, L0), S - 100, { collateral: '0' })
        accepted(raise.result, a.borrower.address)
        expect(await storedS(r)).toEqual(S)
        const request = await treasury.getLoanRequest(r.until1, a.borrower.address)
        expect(request.stakeAmount - old.stakeAmount).toEqual(raise.value - revisionFee(fees.requestLoanFee, 0))
    })

    it('should let a revision before the close raise the loan and change the cap, at the current share and fee', async () => {
        const r = await setup()
        const x = await req(r, 'x', L0, P0, early(r), { maxStake: G(750000) })
        accepted(x.result, x.borrower.address)
        const old = await treasury.getLoanRequest(r.until1, x.borrower.address)
        expect(old.borrowerRewardShare).toEqual(SHARE)
        expect(old.requestFee).toEqual(0n)

        await treasury.sendSetRewardShare(governor.getSender(), { value: '0.1', newRewardShare: 26214n })
        await treasury.sendSetBorrowerFee(governor.getSender(), { value: '0.1', newBorrowerFee: 3277n })
        const state = await treasury.getTreasuryState()
        expect([state.rewardShare, state.borrowerFee]).toEqual([26214n, 3277n])

        // a larger loan at the same rate, a dropped cap: the request takes the governor's current values
        const raised = await req(r, 'x', G(450000), G(675), early(r) + 5, { collateral: '5', maxStake: 0n })
        accepted(raised.result, x.borrower.address)
        const after = await treasury.getLoanRequest(r.until1, x.borrower.address)
        expect([after.loanAmount, after.seatFee, after.maxStake]).toEqual([G(450000), G(675), 0n])
        expect(after.borrowerRewardShare).toEqual(26214n)
        expect(after.requestFee).toEqual(3277n)
        // the pool's take of the higher measured rate on the loan, rounded up, at the borrower's reward share
        const rate =
            (state.lastMeasuredRate ?? 0n) > (state.previousMeasuredRate ?? 0n)
                ? state.lastMeasuredRate
                : state.previousMeasuredRate
        expect(after.minPayment).toEqual(
            ((rate ?? 0n) * G(450000) * (65535n - after.borrowerRewardShare) + 65535n * G(1) - 1n) / (65535n * G(1)),
        )
        // a raised cap: a cap above the ceiling stays as the borrower set it
        const capped = await req(r, 'x', G(450000), G(675), early(r) + 6, { collateral: '0', maxStake: G(760000) })
        accepted(capped.result, x.borrower.address)
        expect((await treasury.getLoanRequest(r.until1, x.borrower.address)).maxStake).toEqual(G(760000))
        const participation = await treasury.getParticipation(r.until1)
        expect(participation.sorted?.get(keyOf(G(675), G(450000)))?.has(idOf(x.borrower.address))).toBe(true)
        expect(participation.sorted?.has(keyOf(P0, L0))).toBe(false)
    })

    it('should evict the lowest request for a new bid after config 16 lowered max_validators, and refuse a revision after E', async () => {
        const r = await setup()
        const a = await req(r, 'a', L0, P0, early(r))
        const b = await req(r, 'b', L0, G(500), early(r))
        const c = await req(r, 'c', L0, G(400), early(r))
        for (const q of [a, b, c]) accepted(q.result, q.borrower.address)
        setMaxValidators(1)
        // a new bid before the close evicts the lowest request, and only that one
        const fresh = await req(r, 'fresh', L0, G(550), early(r) + 5)
        accepted(fresh.result, fresh.borrower.address)
        expect(fresh.result.transactions).toHaveTransaction({ from: treasury.address, to: c.borrower.address })
        expect((await treasury.getParticipation(r.until1)).size).toEqual(3n)
        expect((await treasury.getLoanRequest(r.until1, c.borrower.address)).found).toBe(false)
        // a revision after the close is refused and evicts nobody
        const before = await snapshotState()
        const revision = await req(r, 'a', L1, P1, r.B + 10, { collateral: '0' })
        expectRefused(revision.result, a.borrower.address)
        expect(revision.result.transactions).not.toHaveTransaction({ from: treasury.address, to: b.borrower.address })
        expect(await snapshotState()).toEqual(before)
        expect((await treasury.getParticipation(r.until1)).size).toEqual(3n)
    })

    it('should refuse a request in a state past open with 201', async () => {
        const r = await setup()
        const a = await req(r, 'a', L0, P0, early(r))
        accepted(a.result, a.borrower.address)
        await participate(r, r.D)
        expect((await treasury.getParticipation(r.until1)).stakeHeldUntil).toEqual(
            r.nextRoundUntil + r.stakeHeldFor + 60n,
        )
        // the slot holds the real stake_held_until, so the close check does not fire; the state check refuses
        const revision = await req(r, 'a', L0, P0, r.D + 10, { collateral: '0' })
        expectRefused(revision.result, a.borrower.address)
        const fresh = await req(r, 'fresh', L0, P0, r.D + 10)
        expectRefused(fresh.result, fresh.borrower.address)
    })

    // ---------------------------------------------------------------------------------------------
    // Ordering and decisions
    // ---------------------------------------------------------------------------------------------

    it('should lend the last loan what is left as a tail fill when a late unstake shrinks the pool, with no message from its borrower', async () => {
        // pool about 750,000 after the unstake: A 400k is lent whole, B 400k gets the rest (at least the minimum
        // loan of 300,000), with its pool floor and seat fee scaled (docs/specs/2026-12-12-loan-size-limits.md)
        const r = await setup('900000')
        const a = await req(r, 'a', L0, P0, early(r), { collateral: '1500' })
        const b = await req(r, 'b', L0, G(500), early(r), { collateral: '1500' })
        for (const q of [a, b]) accepted(q.result, q.borrower.address)
        const staker = await blockchain.treasury('staker')
        const wallet = blockchain.openContract(Wallet.createFromAddress(await parent.getWalletAddress(staker.address)))
        const walletFees = await wallet.getWalletFees()
        blockchain.now = r.B + 600 // after the close, before participate_since
        const unstake = await wallet.sendUnstakeTokens(staker.getSender(), {
            value: walletFees.unstakeTokensFee,
            tokens: G(150000),
        })
        expect(unstake.transactions).not.toHaveTransaction({ to: wallet.address, success: false })
        const sent = await treasury.getParticipation(r.until1)
        expect(sent.size).toEqual(2n)

        await participate(r, r.D)
        const staked = (await treasury.getParticipation(r.until1)).staked
        const first = staked?.get(idOf(a.borrower.address))
        const last = staked?.get(idOf(b.borrower.address))
        expect(first?.loanAmount).toEqual(L0)
        expect(last).toBeDefined()
        expect(last?.loanAmount ?? 0n).toBeLessThan(L0)
        expect(last?.loanAmount ?? 0n).toBeGreaterThanOrEqual(G(300000))
        // seat fee scaled down with the loan it gets, rounded down
        expect(last?.seatFee).toEqual((G(500) * (last?.loanAmount ?? 0n)) / L0)
    })

    it('should let the outranked borrower answer a late equal-efficiency smaller request within W, and rank the answer', async () => {
        const [lowName, highName] = await namesByAddress()
        const r = await setup('1000000')
        // X (higher address) and Y (lower) tie; the sniper Z sends a smaller loan at the same price
        const y = await req(r, lowName, L0, P0, early(r))
        const x = await req(r, highName, L0, P0, early(r))
        accepted(y.result, y.borrower.address)
        accepted(x.result, x.borrower.address)
        const kx = keyOf(P0, L0)
        const kz = keyOf(P1, L1)
        expect(kz > kx).toBe(true) // the snipe outranks both
        const z = await req(r, 'sniper', L1, P1, r.B - 300)
        accepted(z.result, z.borrower.address)
        expect(await storedS(r)).toEqual(r.B + 600)

        // X answers inside the new window with a higher price, a normal request
        const answerPay = G(610)
        const ka = keyOf(answerPay, L0)
        expect(ka > kz).toBe(true)
        const answer = await req(r, highName, L0, answerPay, r.B + 599, { collateral: '0' })
        accepted(answer.result, answer.borrower.address)
        expect(await storedS(r)).toEqual(r.B + 599 + W)
        const sorted = (await treasury.getParticipation(r.until1)).sorted
        expect([...(sorted?.keys() ?? [])].sort((p, q) => (p < q ? 1 : -1))).toEqual([ka, kz, kx])

        // the decision ranks the answer: X (answer) and Z are lent whole, Y (400k) no longer fits whole and
        // gets only the rest of the pool as a tail fill
        await participate(r, r.D)
        const staked = (await treasury.getParticipation(r.until1)).staked
        expect(staked?.get(idOf(x.borrower.address))?.loanAmount).toEqual(L0)
        expect(staked?.get(idOf(z.borrower.address))?.loanAmount).toEqual(L1)
        expect(staked?.get(idOf(y.borrower.address))?.loanAmount ?? 0n).toBeLessThan(L0)
    })

    // The loan size limits follow the soft close (docs/specs/2026-12-16-recovery-retry-and-governance-guards.md,
    // Decision 12): a change lands until the stored close, not the base one, and none lands from it.
    it('should take a limit change past the base close, refuse one at the stored close', async () => {
        const r = await setup()
        const lead = await req(r, 'lead', L0, P0, r.B - 600)
        accepted(lead.result, lead.borrower.address)
        const S = await storedS(r)
        expect(S).toBeGreaterThan(r.B)
        const limits = async () => {
            const state = await treasury.getTreasuryState()
            return [state.poolFloorRate, state.minRequestStake, state.maxStakeLimit]
        }
        const outcome = (result: SendMessageResult, success: boolean) => {
            expect(result.transactions).toHaveTransaction(
                success ? { to: treasury.address, success } : { to: treasury.address, success, exitCode: 113 },
            )
        }
        // after B and before S bids still land, and so does a change of either limit
        blockchain.now = r.B + 10
        outcome(
            await treasury.sendSetLoanLimits(governor.getSender(), {
                value: '1',
                minLoan: 310000n,
                maxStakeLimit: 1350000n,
            }),
            true,
        )
        expect(await limits()).toEqual([0n, 310000n, 1350000n])
        // at S every change is refused
        blockchain.now = S
        outcome(
            await treasury.sendSetLoanLimits(governor.getSender(), {
                value: '1',
                minLoan: 320000n,
                maxStakeLimit: 1350000n,
            }),
            false,
        )
        outcome(
            await treasury.sendSetLoanLimits(governor.getSender(), {
                value: '1',
                minLoan: 310000n,
                maxStakeLimit: 0n,
            }),
            false,
        )
        expect(await limits()).toEqual([0n, 310000n, 1350000n])
    })

    describe('distribute with S set', () => {
        async function openWithS() {
            const r = await setup()
            const a = await req(r, 'a', L0, P0, r.B - 600)
            accepted(a.result, a.borrower.address)
            const b = await req(r, 'b', L0, G(500), r.B + 100)
            accepted(b.result, b.borrower.address)
            expect(await storedS(r)).not.toEqual(0)
            return r
        }

        // Runs participate_in_election and stops after its own transaction, where distribute has already
        // written the slot; the rest of the chain (which deletes a round whose requests were all refunded)
        // is drained afterwards.
        async function participateAndLook(r: Round, at: number, elected: boolean) {
            blockchain.now = at
            setConfig(blockchain, config.nextValidators, elected ? createVset(r.until1, r.until1 + r.electedFor) : null)
            const body = beginCell()
                .storeUint(op.participateInElection, 32)
                .storeUint(0, 64)
                .storeUint(r.until1, 32)
                .endCell()
            const iter = await blockchain.sendMessageIter(external({ to: treasury.address, body }))
            const first = await iter.next()
            expect(first.done).toBe(false)
            const participation = await treasury.getParticipation(r.until1)
            expect(participation.stakeHeldUntil).toEqual(r.nextRoundUntil + r.stakeHeldFor + 60n)
            expect(participation.stakeHeldUntil).not.toEqual(BigInt(storedSFrom()))
            const close = await treasury.getAuctionClose(r.until1)
            expect([close.status, close.close]).toEqual([2n, 0n])
            const rest: BlockchainTransaction[] = []
            for (let n = await iter.next(); !n.done; n = await iter.next()) rest.push(n.value)
            return rest
        }
        // what S was, kept by openWithS
        let sBefore = 0
        const storedSFrom = () => sBefore

        it('should leave next_round_until + stake_held_for + 60 in the decide branch', async () => {
            const r = await openWithS()
            sBefore = await storedS(r)
            const rest = await participateAndLook(r, r.D, false)
            expect(rest.some((t) => bodyOp(op.decideLoanRequests)(t.inMessage?.body ?? Cell.EMPTY))).toBe(true)
        })

        it('should leave next_round_until + stake_held_for + 60 in the elected branch', async () => {
            const r = await openWithS()
            sBefore = await storedS(r)
            const rest = await participateAndLook(r, r.D, true)
            expect(rest.some((t) => bodyOp(op.decideLoanRequests)(t.inMessage?.body ?? Cell.EMPTY))).toBe(false)
            expect(rest.some((t) => bodyOp(op.processLoanRequests)(t.inMessage?.body ?? Cell.EMPTY))).toBe(true)
        })

        it('should leave next_round_until + stake_held_for + 60 in the too-late branch', async () => {
            const r = await openWithS()
            sBefore = await storedS(r)
            const rest = await participateAndLook(r, r.D + 700, false)
            expect(rest.some((t) => bodyOp(op.decideLoanRequests)(t.inMessage?.body ?? Cell.EMPTY))).toBe(false)
            expect(rest.some((t) => bodyOp(op.processLoanRequests)(t.inMessage?.body ?? Cell.EMPTY))).toBe(true)
        })
    })

    // ---------------------------------------------------------------------------------------------
    // Getters and gas
    // ---------------------------------------------------------------------------------------------

    it('should report status 0, 1 and 2 from get_auction_close', async () => {
        const r = await setup()
        const none = await treasury.getAuctionClose(r.until1)
        expect([none.status, none.close, none.baseClose, none.participateSince]).toEqual([
            0n,
            BigInt(r.B),
            BigInt(r.B),
            BigInt(r.D),
        ])
        // a past, a far and a zero round_since do not throw
        for (const unknown of [0n, r.until1 - 1n, r.until1 - r.electedFor, r.until1 + r.electedFor]) {
            const past = await treasury.getAuctionClose(unknown)
            expect([past.status, past.close]).toEqual([2n, 0n])
        }
        const a = await req(r, 'a', L0, P0, r.B - 600)
        accepted(a.result, a.borrower.address)
        const open = await treasury.getAuctionClose(r.until1)
        expect([open.status, open.close, open.baseClose, open.participateSince]).toEqual([
            1n,
            BigInt(r.B + 300),
            BigInt(r.B),
            BigInt(r.D),
        ])
        const other = await treasury.getAuctionClose(r.until1 + r.electedFor)
        expect([other.status, other.close]).toEqual([2n, 0n])

        await participate(r, r.D)
        const done = await treasury.getAuctionClose(r.until1)
        expect([done.status, done.close]).toEqual([2n, 0n])
    })

    function computeGas(result: SendMessageResult, from: Address) {
        const tx = result.transactions.find(
            (t) =>
                t.inMessage?.info.type === 'internal' &&
                t.inMessage.info.src.equals(from) &&
                t.inMessage.info.dest.equals(treasury.address),
        )
        if (tx == null) throw new Error('no request_loan transaction')
        const phase = tx.description.type === 'generic' ? tx.description.computePhase : undefined
        if (phase?.type !== 'vm') throw new Error('no compute phase')
        return phase.gasUsed
    }

    function declaredRequestLoanGas() {
        const source = readFileSync(__dirname + '/../contracts/imports/constants.fc', 'utf-8')
        const m = /^\s*const int gas::request_loan\s*=\s*(\d+);/m.exec(source)
        if (m == null) throw new Error('gas::request_loan not found')
        return BigInt(m[1])
    }

    it('should keep request_loan gas below gas::request_loan on a revision after the close, refused', async () => {
        const r = await setup()
        const [name] = await namesByAddress()
        const x = await req(r, name, L0, P0, early(r))
        accepted(x.result, x.borrower.address)
        for (let i = 0; i < 6; i++) {
            const q = await req(r, `rv${String(i)}`, L0, G(700 + i * 20), early(r))
            accepted(q.result, q.borrower.address)
        }
        const revision = await req(r, name, L1, P1, r.B + 5, { collateral: '0' })
        expectRefused(revision.result, revision.borrower.address)
        const gas = computeGas(revision.result, revision.borrower.address)
        console.log('request_loan gas, revision after the close, refused:', gas)
        expect(gas).toBeLessThan(declaredRequestLoanGas())
    })

    it('should keep request_loan gas below gas::request_loan on a zone request that takes the eviction', async () => {
        const r = await setup()
        await openOtherRounds(r)
        setMaxValidators(7)
        for (let i = 0; i < 7; i++) {
            const q = await req(r, `rv${String(i)}`, L0, G(300 + i * 20), early(r))
            accepted(q.result, q.borrower.address)
        }
        expect((await treasury.getParticipation(r.until1)).size).toEqual(7n)
        // in the zone, above the lowest key: the lowest request is evicted and refunded
        const zone = await req(r, 'zone', L0, G(900), r.B - 300)
        accepted(zone.result, zone.borrower.address)
        const evicted = await blockchain.treasury('rv0')
        expect(zone.result.transactions).toHaveTransaction({ from: treasury.address, to: evicted.address })
        expect((await treasury.getParticipation(r.until1)).size).toEqual(7n)
        expect(await storedS(r)).toEqual(r.B + 600)
        const gas = computeGas(zone.result, zone.borrower.address)
        console.log('request_loan gas, zone request with eviction:', gas)
        expect(gas).toBeLessThan(declaredRequestLoanGas())
    })

    // Seven other rounds, with keys that each fork off the path to this round's key at another bit, so that reading and
    // writing the participation costs the most it can.
    async function openOtherRounds(r: Round) {
        const state = await treasury.getTreasuryState()
        for (let bit = 0n; bit < 7n; bit++) {
            state.participations.set(r.until1 ^ (1n << bit), { state: ParticipationState.Held })
        }
        await blockchain.setShardAccount(
            treasury.address,
            createShardAccount({
                workchain: 0,
                address: treasury.address,
                code: treasuryCode,
                data: treasuryConfigToCell(state),
                balance: await treasury.getBalance(),
            }),
        )
    }

    // A book of `count` requests, each from its own borrower, at `early`.
    async function fillBook(r: Round, prefix: string, count: number, pay: (i: number) => bigint) {
        const out: { name: string; borrower: SandboxContract<TreasuryContract> }[] = []
        for (let i = 0; i < count; i++) {
            const name = prefix + String(i)
            const q = await req(r, name, L0, pay(i), early(r))
            accepted(q.result, q.borrower.address)
            out.push({ name, borrower: q.borrower })
        }
        return out
    }

    it('should keep request_loan gas below gas::request_loan with 100 requests in the book', async () => {
        const r = await setup()
        await openOtherRounds(r)
        setMaxValidators(100)
        // payments 300, 305, ... 795: distinct keys; borrower 60 holds P0 = 600
        const book = await fillBook(r, 'fb', 100, (i) => G(300 + i * 5))
        expect((await treasury.getParticipation(r.until1)).size).toEqual(100n)
        const snap = blockchain.snapshot()
        const limit = declaredRequestLoanGas()

        // (a) a zone request that takes the eviction, in the full book
        const zone = await req(r, 'zone', L0, G(900), r.B - 300)
        accepted(zone.result, zone.borrower.address)
        expect(zone.result.transactions).toHaveTransaction({ from: treasury.address, to: book[0].borrower.address })
        expect((await treasury.getParticipation(r.until1)).size).toEqual(100n)
        const zoneGas = computeGas(zone.result, zone.borrower.address)
        console.log('request_loan gas, 100 requests, zone request with eviction:', zoneGas)

        // (b) a revision before the close, in the full book
        await blockchain.loadFrom(snap)
        setConfig(blockchain, config.currentValidators, createVset(r.since1, r.until1))
        const revision = await req(r, book[60].name, G(410000), G(615), early(r) + 5, { collateral: '0' })
        accepted(revision.result, revision.borrower.address)
        const revisionGas = computeGas(revision.result, revision.borrower.address)
        console.log('request_loan gas, 100 requests, revision before the close:', revisionGas)

        // (c) a revision after the close, refused, in the full book
        await blockchain.loadFrom(snap)
        setConfig(blockchain, config.currentValidators, createVset(r.since1, r.until1))
        const refused = await req(r, book[60].name, L1, P1, r.B + 5, { collateral: '0' })
        expectRefused(refused.result, refused.borrower.address)
        const refusedGas = computeGas(refused.result, refused.borrower.address)
        console.log('request_loan gas, 100 requests, revision after the close, refused:', refusedGas)

        expect(zoneGas).toBeLessThan(limit)
        expect(revisionGas).toBeLessThan(limit)
        expect(refusedGas).toBeLessThan(limit)
    })

    // A revision that also takes the eviction is reachable after config 16 lowers max_validators below the book size.
    it('should keep request_loan gas below gas::request_loan on a revision that takes the eviction', async () => {
        const r = await setup()
        await openOtherRounds(r)
        setMaxValidators(100)
        // 100 distinct keys, payments 300, 305, ... 795
        const book = await fillBook(r, 'fb', 100, (i) => G(300 + i * 5))
        expect((await treasury.getParticipation(r.until1)).size).toEqual(100n)
        setMaxValidators(99)
        const revision = await req(r, book[60].name, G(410000), G(616), r.B - 300, { collateral: '0' })
        accepted(revision.result, revision.borrower.address)
        expect(revision.result.transactions).toHaveTransaction({ from: treasury.address, to: book[0].borrower.address })
        expect((await treasury.getParticipation(r.until1)).size).toEqual(99n)
        const worstGas = computeGas(revision.result, revision.borrower.address)
        console.log('request_loan gas, 100 distinct keys, revision with eviction:', worstGas)
        expect(worstGas).toBeLessThan(declaredRequestLoanGas())
    })

    it('should keep request_loan gas below gas::request_loan on a revision that takes the eviction, 100 in one bucket', async () => {
        // the revision keeps its key, the lowest address of the bucket: before the zone, where no raise is asked
        const bucketRound = await setup()
        await openOtherRounds(bucketRound)
        setMaxValidators(100)
        const bucket = await fillBook(bucketRound, 'ob', 100, () => P0)
        const byAddress = [...bucket].sort((a, b) => (idOf(a.borrower.address) < idOf(b.borrower.address) ? -1 : 1))
        setMaxValidators(99)
        const same = await req(bucketRound, byAddress[0].name, L0, P0, early(bucketRound) + 5, { collateral: '0' })
        accepted(same.result, same.borrower.address)
        expect((await treasury.getParticipation(bucketRound.until1)).size).toEqual(99n)
        const bucketGas = computeGas(same.result, same.borrower.address)
        console.log('request_loan gas, one bucket of 100, revision with eviction:', bucketGas)
        expect(bucketGas).toBeLessThan(declaredRequestLoanGas())
    })

    // The worst shapes: the lowest key is shared (a pair, or a triple), so the eviction writes a non-empty bucket back
    // into a wide sorted dict. Payments: the shared key, then distinct keys 310, 315, ...
    const sharedBottomBook = (shared: number) => [
        ...Array.from({ length: shared }, () => 300),
        ...Array.from({ length: 100 - shared }, (_, i) => 310 + i * 5),
    ]

    for (const shared of [2, 3]) {
        it(`should keep request_loan gas below gas::request_loan on a revision that takes the eviction, ${String(shared)} at the bottom`, async () => {
            const r = await setup()
            await openOtherRounds(r)
            setMaxValidators(100)
            const book = await fillBook(r, 'pb', 100, (i) => G(sharedBottomBook(shared)[i]))
            expect((await treasury.getParticipation(r.until1)).size).toEqual(100n)
            setMaxValidators(99)
            const snap = blockchain.snapshot()
            const limit = declaredRequestLoanGas()
            let worstGas = 0n
            // the gas depends on where the borrower's address and key sit, so 40 borrowers revise in turn
            for (let i = 30; i < 70; i++) {
                await blockchain.loadFrom(snap)
                setConfig(blockchain, config.currentValidators, createVset(r.since1, r.until1))
                const revision = await req(r, book[i].name, G(410000), G(700), r.B - 300, { collateral: '0' })
                accepted(revision.result, revision.borrower.address)
                expect((await treasury.getParticipation(r.until1)).size).toEqual(99n)
                const gas = computeGas(revision.result, revision.borrower.address)
                expect(gas).toBeLessThan(limit)
                worstGas = gas > worstGas ? gas : worstGas
            }
            console.log(`request_loan gas, ${String(shared)} at the bottom, revision with eviction, worst:`, worstGas)
        })
    }

    it('should keep request_loan gas below gas::request_loan on a new request that takes the eviction, a pair at the bottom', async () => {
        const r = await setup()
        await openOtherRounds(r)
        setMaxValidators(100)
        await fillBook(r, 'pb', 100, (i) => G(sharedBottomBook(2)[i]))
        const snap = blockchain.snapshot()
        const limit = declaredRequestLoanGas()
        let worstGas = 0n
        let worstName = ''
        // the 40 borrower addresses of the reviewer's sweep, which include the worst one, nm25
        for (let n = 0; n < 40; n++) {
            await blockchain.loadFrom(snap)
            setConfig(blockchain, config.currentValidators, createVset(r.since1, r.until1))
            const name = 'nm' + String(n)
            const zone = await req(r, name, L0, G(305), r.B - 300)
            accepted(zone.result, zone.borrower.address)
            expect((await treasury.getParticipation(r.until1)).size).toEqual(100n)
            const gas = computeGas(zone.result, zone.borrower.address)
            console.log('request_loan gas, pair at the bottom, new request with eviction,', name + ':', gas)
            expect(gas).toBeLessThan(limit)
            if (gas > worstGas) {
                worstGas = gas
                worstName = name
            }
        }
        console.log('request_loan gas, pair at the bottom, new request with eviction, worst:', worstName, worstGas)
    })

    it('should keep request_loan gas below gas::request_loan with 100 requests in one bucket', async () => {
        const r = await setup()
        await openOtherRounds(r)
        setMaxValidators(100)
        const book = await fillBook(r, 'ob', 100, () => P0)
        const bucket = (await treasury.getParticipation(r.until1)).sorted?.get(keyOf(P0, L0))
        expect(bucket?.size).toEqual(100)
        const byAddress = [...book].sort((a, b) => (idOf(a.borrower.address) < idOf(b.borrower.address) ? -1 : 1))
        const snap = blockchain.snapshot()
        const limit = declaredRequestLoanGas()

        // a revision after the close, refused: the highest address of the bucket
        const refused = await req(r, byAddress[99].name, L1, P1, r.B + 5, { collateral: '0' })
        expectRefused(refused.result, refused.borrower.address)
        const refusedGas = computeGas(refused.result, refused.borrower.address)
        console.log('request_loan gas, one bucket of 100, revision after the close, refused:', refusedGas)

        // a revision before the close that leaves the bucket: the highest address, then the lowest
        await blockchain.loadFrom(snap)
        setConfig(blockchain, config.currentValidators, createVset(r.since1, r.until1))
        const revision = await req(r, byAddress[99].name, L1, P1, early(r) + 5, { collateral: '0' })
        accepted(revision.result, revision.borrower.address)
        const revisionGas = computeGas(revision.result, revision.borrower.address)
        console.log('request_loan gas, one bucket of 100, revision before the close:', revisionGas)

        // (b) in the zone, a request in the same bucket with the eviction taken: the new request has the
        // top key and the bottom bucket's highest-address member is evicted
        await blockchain.loadFrom(snap)
        setConfig(blockchain, config.currentValidators, createVset(r.since1, r.until1))
        const zone = await req(r, 'zone', L0, G(900), r.B - 300)
        accepted(zone.result, zone.borrower.address)
        const zoneGas = computeGas(zone.result, zone.borrower.address)
        console.log('request_loan gas, one bucket of 100, zone request with eviction:', zoneGas)

        expect(refusedGas).toBeLessThan(limit)
        expect(revisionGas).toBeLessThan(limit)
        expect(zoneGas).toBeLessThan(limit)
    })
})
