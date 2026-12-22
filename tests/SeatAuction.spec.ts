import { readFileSync } from 'fs'
import { compile } from '@ton/blueprint'
import { Blockchain, SandboxContract, SendMessageResult, TreasuryContract, createShardAccount } from '@ton/sandbox'
import '@ton/test-utils'
import { Address, Cell, Dictionary, Message, beginCell, toNano } from '@ton/core'
import {
    bodyOp,
    createNewStakeMsg,
    createVset,
    getElector,
    measuredFloorFor,
    measuredRatesForFloor,
    setConfig,
    updateFeeConfig,
} from './helper'
import { config, err, op } from '../wrappers/common'
import {
    Request,
    Treasury,
    TreasuryFees,
    emptyDictionaryValue,
    participationDictionaryValue,
    treasuryConfigToCell,
} from '../wrappers/Treasury'
import { createElectionConfig, electorConfigToCell } from '../wrappers/elector-test/Elector'
import { Parent } from '../wrappers/Parent'
import { buildBlockchainLibraries, exportLibCode } from '../wrappers/Librarian'

// The seat fee auction: bids rank by seat fee per GRAM of loan, and every loan owes the pool the governor's
// floor rate. See docs/specs/2026-12-09-seat-fee-auction.md; each test names the acceptance criterion it
// proves. Since the share-only top-up (docs/specs/2026-12-12-leftover-top-up-share-only.md) a top-up leaves
// m and F as bid, and the collateral limits it only against a proportional fine; since the loan size limits
// (docs/specs/2026-12-12-loan-size-limits.md) the first bid that no longer fits whole gets a tail fill.

const G = (n: number | string) => toNano(String(n))
// config 17's max_stake_factor in these tests: 1000.0, so that the stake ceiling (minimum loan x factor) is
// never what these tests hit, whatever loan sizes they bid; the bids sign the same factor
const WIDE_FACTOR = 65_536_000n
const two32 = 1n << 32n
const two48 = 1n << 48n
const two80 = 1n << 80n
const billion = 1_000_000_000n

// config 40, misbehaviour_punishment_config_v1, with the three intervals and the medium values unused
interface Punishment {
    flat: bigint
    prop: bigint
    sevFlat: bigint
    sevProp: bigint
    longFlat: bigint
    longProp: bigint
}

function punishmentCell(p: Punishment): Cell {
    return beginCell()
        .storeUint(1, 8)
        .storeCoins(p.flat)
        .storeUint(p.prop, 32)
        .storeUint(p.sevFlat, 16)
        .storeUint(p.sevProp, 16)
        .storeUint(0, 16) // unpunishable_interval
        .storeUint(0, 16) // long_interval
        .storeUint(p.longFlat, 16)
        .storeUint(p.longProp, 16)
        .storeUint(0, 16) // medium_interval
        .storeUint(0, 16) // medium_flat_mult
        .storeUint(0, 16) // medium_proportional_mult
        .endCell()
}

// (phi, f) as max_recommended_punishment_for_validator_misbehaviour computes them; 101 GRAM and 0 without
// config 40
function fines(p: Punishment | null): [bigint, bigint] {
    if (p == null) return [G(101), 0n]
    const phi = (((p.flat * p.sevFlat) >> 8n) * p.longFlat) >> 8n
    const f = (((p.prop * p.sevProp) >> 8n) * p.longProp) >> 8n
    return [phi, f]
}

// P(T), exactly as the contract computes it
function maxPunishment(p: Punishment | null, stake: bigint): bigint {
    if (p == null) return G(101)
    const [phi, f] = fines(p)
    const v = phi + (stake * f) / two32
    return v < stake ? v : stake
}

const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b
// A bid's min_payment when the measured rates are those of `poolFloorRate` (see makeEnv): the pool's take of the rate
// on the loan, at the reward share of 1799, rounded up.
const floorFor = measuredFloorFor
const min = (a: bigint, b: bigint) => (a < b ? a : b)
const max = (a: bigint, b: bigint) => (a > b ? a : b)

// The room a loan's top-up may take (docs/specs/2026-12-12-leftover-top-up-share-only.md, Decision 2):
// min(C, L + S + L) - L - S, C being max_stake when set, at most the stake ceiling T; with a proportional
// fine part in force, all of it or none, as the collateral covers m + b + F + P(L + S + room) or not.
function accrualRoom(
    loan: bigint,
    stake: bigint,
    maxStake: bigint,
    m: bigint,
    seatFee: bigint,
    burn: bigint,
    p: Punishment | null,
    T: bigint,
): bigint {
    const C = maxStake !== 0n ? min(maxStake, T) : T
    const room = max(0n, min(C, loan + stake + loan) - loan - stake)
    if (fines(p)[1] === 0n) return room
    return stake >= m + burn + seatFee + maxPunishment(p, loan + stake + room) ? room : 0n
}

// formula 5
const sortKey = (seatFee: bigint, loan: bigint) => (((seatFee * two48) / loan) << 80n) + (two80 - max(1n, loan >> 40n))

// A small seeded generator, so a failing fuzz case can be replayed.
function prng(seed: number) {
    let a = seed >>> 0
    const next = () => {
        a = (a + 0x6d2b79f5) >>> 0
        let t = a
        t = Math.imul(t ^ (t >>> 15), t | 1)
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
    const big = (lo: bigint, hi: bigint) => lo + (BigInt(Math.floor(next() * 2 ** 53)) * (hi - lo + 1n)) / 2n ** 53n
    return { next, big }
}

describe('Seat Auction', () => {
    let electorCode: Cell
    let treasuryCode: Cell
    let previousCode: Cell
    let previousLoanCode: Cell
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
        previousCode = Cell.fromBoc(readFileSync(__dirname + '/fixtures/treasury-b8a49e87-code.boc'))[0]
        expect(previousCode.hash().toString('hex').startsWith('b8a49e87')).toBe(true)
        previousLoanCode = Cell.fromBoc(readFileSync(__dirname + '/fixtures/loan-e0b8d215-code.boc'))[0]
    })

    interface Env {
        blockchain: Blockchain
        treasury: SandboxContract<Treasury>
        governor: SandboxContract<TreasuryContract>
        halter: SandboxContract<TreasuryContract>
        recipient: SandboxContract<TreasuryContract>
        staker: SandboxContract<TreasuryContract>
        fees: TreasuryFees
        electorAddress: Address
    }

    interface EnvOptions {
        // the pool floor follows the measured rates now: this seeds both with the rate that gives this floor rate
        poolFloorRate?: bigint
        minSeatRate?: bigint
        borrowerFee?: bigint
        governanceFee?: bigint
        punishment?: Punishment | null
        // config 17's max_stake in whole GRAM, which bounds the stake ceiling T (default 10,000,000)
        maxStake17?: number
    }

    // A treasury with the given rates, and config 17's min_stake lowered to 10,000 GRAM so that loans
    // below the sandbox's 300,000 GRAM need no outsized collateral.
    async function makeEnv(opts: EnvOptions = {}): Promise<Env> {
        const blockchain = await Blockchain.create()
        blockchain.libs = blockchainLibs
        updateFeeConfig(blockchain)
        const stake = beginCell()
            .storeCoins(G(10000))
            .storeCoins(G(opts.maxStake17 ?? 10000000))
            .storeCoins(G(75000000))
            .storeUint(WIDE_FACTOR, 32)
            .endCell()
        setConfig(blockchain, 17n, stake)
        if (opts.punishment != null) setConfig(blockchain, 40n, punishmentCell(opts.punishment))
        const halter = await blockchain.treasury('halter')
        const governor = await blockchain.treasury('governor')
        const recipient = await blockchain.treasury('seat-fee-recipient')
        const staker = await blockchain.treasury('staker', { balance: G(100000000) })
        const treasury = blockchain.openContract(
            Treasury.createFromConfig(
                {
                    totalCoins: G(10),
                    totalTokens: G(10),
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
                    previousRate: billion,
                    currentRate: billion,
                    windowDuration: 0n,
                    lastSettledRound: 0n,
                    halter: halter.address,
                    governor: governor.address,
                    proposedGovernor: null,
                    governanceFee: opts.governanceFee ?? 0n,
                    minRequestStake: 10000n,
                    borrowerFee: opts.borrowerFee ?? 0n,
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
                    midRate: billion,
                    midRound: 0n,
                    ...(opts.poolFloorRate === undefined ? {} : measuredRatesForFloor(opts.poolFloorRate)),
                    minSeatRate: opts.minSeatRate ?? 0n,
                    seatFeeRecipient: recipient.address,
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
        return {
            blockchain,
            treasury,
            governor,
            halter,
            recipient,
            staker,
            fees,
            electorAddress: getElector(blockchain),
        }
    }

    const idOf = (a: Address) => BigInt('0x' + a.hash.toString('hex'))
    const nowSec = (e: Env) => BigInt(e.blockchain.now ?? Math.floor(Date.now() / 1000))

    interface Round {
        times: Awaited<ReturnType<Treasury['getTimes']>>
        electedFor: bigint
        until1: bigint
    }

    // Deposits `deposit` GRAM and opens the round every test here bids into.
    async function openRound(e: Env, deposit: bigint): Promise<Round> {
        const times = await e.treasury.getTimes()
        const electedFor = times.nextRoundSince - times.currentRoundSince
        const since1 = nowSec(e)
        const until1 = since1 + electedFor
        setConfig(e.blockchain, config.currentValidators, createVset(since1, until1))
        if (deposit > 0n) {
            await e.treasury.sendDepositCoins(e.staker.getSender(), { value: deposit + e.fees.depositCoinsFee })
        }
        await e.blockchain.setShardAccount(
            e.electorAddress,
            createShardAccount({
                workchain: -1,
                address: e.electorAddress,
                code: electorCode,
                data: electorConfigToCell({ currentElection: createElectionConfig({ electAt: until1 }) }),
                balance: G(1),
            }),
        )
        return { times: await e.treasury.getTimes(), electedFor, until1 }
    }

    interface Bid {
        loan: bigint
        seatFee: bigint
        collateral: bigint
        maxStake?: bigint
    }

    async function bid(e: Env, round: Round, borrower: SandboxContract<TreasuryContract>, b: Bid) {
        const loan = await e.treasury.getLoanAddress(borrower.address, round.until1)
        return e.treasury.sendRequestLoanV2(borrower.getSender(), {
            value: b.collateral + e.fees.requestLoanFee,
            roundSince: round.until1,
            loanAmount: b.loan,
            seatFee: b.seatFee,
            maxStake: b.maxStake ?? 0n,
            newStakeMsg: await createNewStakeMsg(loan, round.until1, WIDE_FACTOR),
        })
    }

    // config 34 as participate_in_election needs it: the round being lent is next, its election open
    function openElection(e: Env, round: Round) {
        const since2 = nowSec(e) - round.times.participateSince + round.times.currentRoundSince
        setConfig(e.blockchain, config.currentValidators, createVset(since2, since2 + round.electedFor))
        setConfig(e.blockchain, config.nextValidators, null)
    }

    async function elect(e: Env, round: Round) {
        openElection(e, round)
        return e.treasury.sendParticipateInElection({ roundSince: round.until1 })
    }

    // participate_in_election, stepping through its chain: returns the amount distribute made available
    async function electStepping(e: Env, round: Round): Promise<bigint> {
        openElection(e, round)
        const message: Message = {
            info: { type: 'external-in', dest: e.treasury.address, importFee: 0n },
            body: beginCell()
                .storeUint(op.participateInElection, 32)
                .storeUint(0, 64)
                .storeUint(round.until1, 32)
                .endCell(),
        }
        const iter = await e.blockchain.sendMessageIter(message)
        await iter.next()
        // distribute keeps the available amount in total_staked until the decide chain has run
        const available = (await e.treasury.getParticipation(round.until1)).totalStaked ?? 0n
        for (;;) {
            const n = await iter.next()
            if (n.done === true) break
        }
        return available
    }

    async function stakedOf(e: Env, round: Round, borrower: Address): Promise<Request | undefined> {
        return (await e.treasury.getParticipation(round.until1)).staked?.get(idOf(borrower))
    }

    function bounced(result: SendMessageResult, from: Address, to: Address, exitCode: number) {
        expect(result.transactions).toHaveTransaction({ from, to, success: false, exitCode })
        expect(result.transactions).toHaveTransaction({ from: to, to: from, inMessageBounced: true })
    }

    function valueTo(result: SendMessageResult, to: Address, opcode: number): bigint {
        for (const t of result.transactions) {
            const info = t.inMessage?.info
            if (info?.type !== 'internal' || !info.dest.equals(to)) continue
            const body = t.inMessage?.body
            if (body == null || body.beginParse().remainingBits < 32) continue
            if (body.beginParse().loadUint(32) === opcode) return info.value.coins
        }
        return 0n
    }

    async function treasuryData(e: Env): Promise<string> {
        const c = await e.blockchain.getContract(e.treasury.address)
        if (c.accountState?.type !== 'active') throw new Error('treasury not active')
        return c.accountState.state.data?.hash().toString('hex') ?? ''
    }

    // Two borrowers whose addresses are ordered, so that tests can put the lower address at a disadvantage.
    async function orderedPair(e: Env, a: string, b: string) {
        const x = await e.blockchain.treasury(a)
        const y = await e.blockchain.treasury(b)
        return idOf(x.address) < idOf(y.address) ? { low: x, high: y } : { low: y, high: x }
    }

    // Moves the clock past the round's soft close, into the fee-change window.
    function pastClose(e: Env, round: Round) {
        e.blockchain.now = Number(round.times.participateSince - 14400n + 60n)
    }

    // Puts the clock where no participation exists for the round get_times names and participate_since
    // has passed: the fee-change window's third case.
    function intoEmptyWindow(e: Env) {
        const now = nowSec(e)
        setConfig(e.blockchain, config.currentValidators, createVset(now + 9092n - 65536n, now + 9092n))
    }

    // Since the tail fill (docs/specs/2026-12-12-loan-size-limits.md) the first bid that no longer fits whole
    // is lent what is left of the round: the winner gets its whole loan, the loser less than it asked.
    async function expectRanked(
        e: Env,
        round: Round,
        winner: Address,
        winnerLoan: bigint,
        loser: Address,
        loserLoan: bigint,
    ) {
        expect((await stakedOf(e, round, winner))?.loanAmount).toEqual(winnerLoan)
        expect((await stakedOf(e, round, loser))?.loanAmount ?? 0n).toBeLessThan(loserLoan)
    }

    // -----------------------------------------------------------------------------------------------
    // Criterion 1: ties and the exact fee
    // -----------------------------------------------------------------------------------------------

    it('should let F + 1 nanoGRAM beat F on the same loan when only one fits, whatever the addresses', async () => {
        const e = await makeEnv()
        const round = await openRound(e, G(300000))
        // the lower address bids one nanoGRAM less, so the address tie-break cannot be what decides
        const { low, high } = await orderedPair(e, 'a', 'b')
        const loan = G(200000)
        expect(loan).toBeLessThanOrEqual(two48) // 1 nanoGRAM moves the key
        await bid(e, round, low, { loan, seatFee: G(50), collateral: G(200) })
        await bid(e, round, high, { loan, seatFee: G(50) + 1n, collateral: G(200) })
        await elect(e, round)
        await expectRanked(e, round, high.address, loan, low.address, loan)
    })

    it('should let the smaller loan win at an equal rate, then the lower address', async () => {
        // equal rates, 20 on 100k and 40 on 200k: the smaller loan is decided first and the larger no
        // longer fits, although it bid from the lower address
        {
            const e = await makeEnv()
            const round = await openRound(e, G(250000))
            const { low, high } = await orderedPair(e, 'c', 'd')
            await bid(e, round, low, { loan: G(200000), seatFee: G(40), collateral: G(200) })
            await bid(e, round, high, { loan: G(100000), seatFee: G(20), collateral: G(200) })
            expect(sortKey(G(40), G(200000)) >> 80n).toEqual(sortKey(G(20), G(100000)) >> 80n)
            await elect(e, round)
            await expectRanked(e, round, high.address, G(100000), low.address, G(200000))
        }
        // the same rate and loan: the lower address wins
        {
            const e = await makeEnv()
            const round = await openRound(e, G(300000))
            const { low, high } = await orderedPair(e, 'c', 'd')
            await bid(e, round, high, { loan: G(200000), seatFee: G(40), collateral: G(200) })
            await bid(e, round, low, { loan: G(200000), seatFee: G(40), collateral: G(200) })
            await elect(e, round)
            await expectRanked(e, round, low.address, G(200000), high.address, G(200000))
        }
    })

    it('should tie rates within 2^-48 per nanoGRAM on a large loan, about 3.6 nanoGRAM on 1M GRAM', async () => {
        const loan = G(1000000)
        // the smallest fee from 600 GRAM whose key equals the key of the fee 3 nanoGRAM above it
        let fee = G(600)
        while (sortKey(fee, loan) !== sortKey(fee + 3n, loan)) fee += 1n
        const e = await makeEnv()
        const round = await openRound(e, G(1500000))
        const { low, high } = await orderedPair(e, 'e', 'f')
        // the lower address bids 3 nanoGRAM less and still wins: inside the band, the address decides
        await bid(e, round, high, { loan, seatFee: fee + 3n, collateral: G(800) })
        await bid(e, round, low, { loan, seatFee: fee, collateral: G(800) })
        await elect(e, round)
        await expectRanked(e, round, low.address, loan, high.address, loan)
    })

    // Criterion 2
    it('should rank by rate: 60 GRAM on 1M beats 100 GRAM on 2M when only one fits', async () => {
        const e = await makeEnv()
        const round = await openRound(e, G(2500000))
        const big = await e.blockchain.treasury('big')
        const small = await e.blockchain.treasury('small')
        await bid(e, round, big, { loan: G(2000000), seatFee: G(100), collateral: G(300) })
        await bid(e, round, small, { loan: G(1000000), seatFee: G(60), collateral: G(300) })
        await elect(e, round)
        await expectRanked(e, round, small.address, G(1000000), big.address, G(2000000))
    })

    // Criterion 3
    it('should accept a bid at exactly the minimum rate, refuse one nanoGRAM less with 114, and refuse the rate cap', async () => {
        const e = await makeEnv({ minSeatRate: 50000n })
        const round = await openRound(e, 0n)
        const loan = G(300000)
        const minimum = (50000n * loan) / billion
        expect(minimum * billion).toEqual(50000n * loan) // exactly r_min * L / 10^9
        expect(minimum).toEqual(G(15))

        const short = await e.blockchain.treasury('short')
        const r1 = await bid(e, round, short, { loan, seatFee: minimum - 1n, collateral: G(200) })
        // refused, and the collateral comes back in the bounce
        bounced(r1, short.address, e.treasury.address, err.seatFeeTooLow)
        expect((await e.treasury.getTreasuryState()).totalBorrowersStake).toEqual(0n)

        const exact = await e.blockchain.treasury('exact')
        const r2 = await bid(e, round, exact, { loan, seatFee: minimum, collateral: G(200) })
        expect(r2.transactions).toHaveTransaction({ from: exact.address, to: e.treasury.address, success: true })

        // the rate cap: seat_fee * 2^48 < 2^40 * loan, i.e. below loan / 256
        const cap = loan / 256n
        expect(cap * 256n).toEqual(loan)
        const atCap = await e.blockchain.treasury('at-cap')
        const r3 = await bid(e, round, atCap, { loan, seatFee: cap, collateral: cap + G(200) })
        bounced(r3, atCap.address, e.treasury.address, err.invalidParameters)
        const below = await e.blockchain.treasury('below-cap')
        const r4 = await bid(e, round, below, { loan, seatFee: cap - 1n, collateral: cap + G(200) })
        expect(r4.transactions).toHaveTransaction({ from: below.address, to: e.treasury.address, success: true })
    })

    // Criterion 4
    it('should refuse old request_loan, set_seat_fee and both set_auction_floors ops, changing nothing', async () => {
        const e = await makeEnv({ poolFloorRate: 585938n, minSeatRate: 50000n })
        const round = await openRound(e, G(300000))
        const before = await treasuryData(e)
        const stateBefore = await e.treasury.getTreasuryState()

        const borrower = await e.blockchain.treasury('old-borrower')
        const r1 = await e.treasury.sendRequestLoan(borrower.getSender(), {
            value: G(500) + e.fees.requestLoanFee,
            roundSince: round.until1,
            loanAmount: G(300000),
            minPayment: G(176),
            maxStake: 0n,
            newStakeMsg: await createNewStakeMsg(
                await e.treasury.getLoanAddress(borrower.address, round.until1),
                round.until1,
            ),
        })
        bounced(r1, borrower.address, e.treasury.address, err.invalidOp)

        intoEmptyWindow(e) // in the window, so that the old ops are refused for their op alone
        const r2 = await e.treasury.sendSetSeatFee(e.governor.getSender(), {
            value: '0.1',
            seatFee: G(50),
            recipient: e.recipient.address,
        })
        expect(r2.transactions).toHaveTransaction({ to: e.treasury.address, success: false, exitCode: err.invalidOp })
        const r3 = await e.treasury.sendSetAuctionFloors(e.governor.getSender(), {
            value: '0.1',
            minEfficiency: 600n,
            minRequestStake: 10000n,
            stakeCapFloor: 0n,
        })
        expect(r3.transactions).toHaveTransaction({ to: e.treasury.address, success: false, exitCode: err.invalidOp })
        // set_auction_floors_v2 is refused the same way since the pool floor follows the measured rates
        const r4 = await e.treasury.sendSetAuctionFloorsV2(e.governor.getSender(), {
            value: '0.1',
            poolFloorRate: 585938n,
            minRequestStake: 10000n,
            maxStakeLimit: 0n,
        })
        expect(r4.transactions).toHaveTransaction({ to: e.treasury.address, success: false, exitCode: err.invalidOp })

        expect(await treasuryData(e)).toEqual(before)
        const stateAfter = await e.treasury.getTreasuryState()
        expect(stateAfter.minSeatRate).toEqual(stateBefore.minSeatRate)
        expect(stateAfter.poolFloorRate).toEqual(stateBefore.poolFloorRate)
        expect(stateAfter.participations.size).toEqual(0)
    })

    // Criterion 5
    it('should snapshot min_payment from the measured rates and require exactly the collateral owed', async () => {
        const rPool = 585938n
        const e = await makeEnv({ poolFloorRate: rPool, borrowerFee: 1000n })
        const round = await openRound(e, 0n)
        const loan = G(300001) + 7n
        const m = floorFor(rPool, loan)
        // the rounding is exercised
        const index34 = (measuredRatesForFloor(rPool).lastMeasuredRate * 63736n + 65534n) / 65535n
        expect((index34 * loan) % billion).not.toEqual(0n)
        const b = G(1)
        const F = G(31) + 5n
        let s = m + b + F + G(101)
        for (let i = 0; i < 4; i++) s = m + b + F + (await e.treasury.getMaxPunishment(loan + s))
        expect(s).toEqual(m + b + F + (await e.treasury.getMaxPunishment(loan + s)))

        const short = await e.blockchain.treasury('short')
        const r1 = await bid(e, round, short, { loan, seatFee: F, collateral: s - 1n })
        bounced(r1, short.address, e.treasury.address, err.insufficientFunds)

        const enough = await e.blockchain.treasury('enough')
        const r2 = await bid(e, round, enough, { loan, seatFee: F, collateral: s })
        expect(r2.transactions).toHaveTransaction({ from: enough.address, to: e.treasury.address, success: true })
        const request = await e.treasury.getLoanRequest(round.until1, enough.address)
        expect(request.minPayment).toEqual(m)
        expect(request.seatFee).toEqual(F)
        expect(request.stakeAmount).toEqual(s)
    })

    // -----------------------------------------------------------------------------------------------
    // Criterion 6: the fuzz, against a reference model of the decision
    // -----------------------------------------------------------------------------------------------

    interface ModelRequest {
        addr: bigint
        loan: bigint
        stake: bigint
        m: bigint
        seatFee: bigint
        burn: bigint
        maxStake: bigint
    }
    interface ModelResult {
        loan: bigint
        accrue: bigint
        m: bigint
        seatFee: bigint
    }

    // decide_loan_requests, written out independently: the auction walk with the tail fill, then the
    // water-fill. These tests' minimum loan and config 17 min_stake are both 10,000 GRAM.
    function model(requests: ModelRequest[], available: bigint, p: Punishment | null, T: bigint) {
        const sorted = [...requests].sort((x, y) => {
            const kx = sortKey(x.seatFee, x.loan)
            const ky = sortKey(y.seatFee, y.loan)
            if (kx !== ky) return kx > ky ? -1 : 1
            return x.addr < y.addr ? -1 : 1
        })
        let left = available
        let allocated = 0n
        const accepted: ModelRequest[] = []
        for (const r of sorted) {
            if (left >= r.loan) {
                left -= r.loan
                allocated += r.loan
                accepted.push(r)
            } else if (left > 0n && left >= G(10000) && left + r.stake >= G(10000) + G(1)) {
                const fill = left
                accepted.push({
                    ...r,
                    loan: fill,
                    m: ceilDiv(r.m * fill, r.loan),
                    seatFee: (r.seatFee * fill) / r.loan,
                })
                allocated += fill
                left = 0n
            }
        }
        const roomOf = (r: ModelRequest) => accrualRoom(r.loan, r.stake, r.maxStake, r.m, r.seatFee, r.burn, p, T)
        const keyOf = (r: ModelRequest) => (roomOf(r) * two32) / r.loan
        accepted.sort((x, y) => {
            const kx = keyOf(x)
            const ky = keyOf(y)
            if (kx !== ky) return kx < ky ? -1 : 1
            return x.addr < y.addr ? -1 : 1
        })
        const result = new Map<bigint, ModelResult & { room: bigint }>()
        for (const r of accepted) {
            const room = roomOf(r)
            const accrue = min((left * r.loan) / allocated, room)
            allocated -= r.loan
            const covered = r.stake >= r.m + r.burn + r.seatFee + maxPunishment(p, r.loan + accrue + r.stake)
            if (accrue > 0n && covered) {
                left -= accrue
                result.set(r.addr, { loan: r.loan, accrue, m: r.m, seatFee: r.seatFee, room })
            } else {
                result.set(r.addr, { loan: r.loan, accrue: 0n, m: r.m, seatFee: r.seatFee, room })
            }
        }
        return { result, left }
    }

    it('should keep every top-up covered, leave nothing idle while a loan has room, and match the model (fuzz)', async () => {
        const rng = prng(20261209)
        const cases = 24
        let topped = 0
        let idleAtRoom = 0
        let roomBound = 0
        let filled = 0
        for (let c = 0; c < cases; c++) {
            const punishment: Punishment | null =
                rng.next() < 0.25
                    ? null
                    : {
                          flat: rng.big(0n, G(300)),
                          prop: rng.next() < 0.4 ? 0n : rng.big(0n, 1n << 26n),
                          sevFlat: rng.next() < 0.5 ? 256n : rng.big(128n, 512n),
                          sevProp: rng.next() < 0.5 ? 256n : rng.big(128n, 512n),
                          longFlat: rng.next() < 0.5 ? 256n : rng.big(128n, 512n),
                          longProp: rng.next() < 0.5 ? 256n : rng.big(128n, 512n),
                      }
            const rPool = rng.next() < 0.2 ? 0n : rng.big(0n, 2000000n)
            const borrowerFee = rng.next() < 0.5 ? 0n : 1000n
            // T = 410,000: every loan and its collateral fit, and a cap below it is raised to it
            const e = await makeEnv({ poolFloorRate: rPool, borrowerFee, punishment, maxStake17: 410000 })
            const burn = borrowerFee > 0n ? G(1) : 0n
            const n = Number(rng.big(2n, 8n))
            const bids: (Bid & { who: SandboxContract<TreasuryContract> })[] = []
            let total = 0n
            for (let i = 0; i < n; i++) {
                const loan = rng.big(G(50000), G(400000))
                const seatFee = rng.next() < 0.15 ? 0n : rng.big(0n, loan / 300n)
                const m = floorFor(rPool, loan)
                // the least collateral that passes the request check, then a random headroom
                let s = m + burn + seatFee + fines(punishment)[0]
                while (s < m + burn + seatFee + maxPunishment(punishment, loan + s)) {
                    s = m + burn + seatFee + maxPunishment(punishment, loan + s)
                }
                s += rng.next() < 0.3 ? 0n : rng.big(0n, G(500))
                // request_loan_v2 raises a non-zero cap below T to T, so the model is given the raised cap
                const rawCap = rng.next() < 0.4 ? 0n : loan + s + rng.big(0n, G(300000))
                const maxStake = rawCap > 0n && rawCap < G(410000) ? G(410000) : rawCap
                bids.push({
                    loan,
                    seatFee,
                    collateral: s,
                    maxStake,
                    who: await e.blockchain.treasury('fuzz-' + String(c) + '-' + String(i)),
                })
                total += loan
            }
            const deposit = rng.big(total / 2n, total * 2n)
            const round = await openRound(e, deposit)
            for (const b of bids) {
                const r = await bid(e, round, b.who, b)
                expect(r.transactions).toHaveTransaction({ from: b.who.address, to: e.treasury.address, success: true })
            }
            const available = await electStepping(e, round)
            const requests: ModelRequest[] = bids.map((b) => ({
                addr: idOf(b.who.address),
                loan: b.loan,
                stake: b.collateral,
                m: floorFor(rPool, b.loan),
                seatFee: b.seatFee,
                burn,
                maxStake: b.maxStake ?? 0n,
            }))
            const expected = model(requests, available, punishment, G(410000))
            const staked = (await e.treasury.getParticipation(round.until1)).staked
            expect(staked?.size ?? 0).toEqual(expected.result.size)

            let lent = 0n
            let allFull = true
            for (const r of requests) {
                const want = expected.result.get(r.addr)
                const got = staked?.get(r.addr)
                if (want == null) {
                    expect(got).toBeUndefined()
                    continue
                }
                if (got == null) throw new Error('case ' + String(c) + ': an accepted loan was not staked')
                // agreement with the model
                expect([got.loanAmount, got.accrueAmount, got.minPayment, got.seatFee]).toEqual([
                    want.loan,
                    want.accrue,
                    want.m,
                    want.seatFee,
                ])
                if (got.loanAmount < r.loan) filled++
                // every accrued request stays covered
                expect(got.stakeAmount).toBeGreaterThanOrEqual(
                    got.minPayment +
                        burn +
                        (got.seatFee ?? 0n) +
                        maxPunishment(punishment, got.loanAmount + got.accrueAmount + got.stakeAmount),
                )
                if (got.accrueAmount < want.room) allFull = false
                if (got.accrueAmount > 0n) topped++
                if (want.room > 0n && got.accrueAmount === want.room) roomBound++
                lent += got.loanAmount + got.accrueAmount
            }
            // what was available is lent, or every loan is full
            expect(lent).toBeLessThanOrEqual(available)
            if (lent < available) {
                expect(allFull).toBe(true)
                idleAtRoom++
            }
            expect(available - lent).toEqual(expected.left)
        }
        // the cases are not degenerate: top-ups happen, rooms bind, tail fills happen, and leftovers stay only
        // at full
        expect(topped).toBeGreaterThan(cases)
        expect(roomBound).toBeGreaterThan(0)
        expect(filled).toBeGreaterThan(0)
        expect(idleAtRoom).toBeGreaterThan(0)
    }, 600000)

    // Criterion 7
    // Criterion 7 of the seat fee auction (a thin collateral limits the top-up) is replaced by the share-only
    // top-up: with no proportional fine, collateral that covers the loan covers any top-up.
    it('should give a loan with thin collateral the same top-up as a thick one, with m and F as bid', async () => {
        const rPool = 585938n
        const e = await makeEnv({ poolFloorRate: rPool, minSeatRate: 50000n })
        const round = await openRound(e, G(900000))
        const loan = G(300000)
        const F = G(15)
        const m = floorFor(rPool, loan)
        const thin = await e.blockchain.treasury('thin')
        const thick = await e.blockchain.treasury('thick')
        // 30 GRAM over what the request check needs
        const thinStake = m + F + G(101) + G(30)
        await bid(e, round, thin, { loan, seatFee: F, collateral: thinStake })
        await bid(e, round, thick, { loan, seatFee: F, collateral: G(10000) })
        const available = await electStepping(e, round)
        const a = await stakedOf(e, round, thin.address)
        const b = await stakedOf(e, round, thick.address)
        if (a == null || b == null) throw new Error('both loans should be staked')
        // each takes half the leftover, to the nanoGRAM of the first muldiv, and nothing is left idle
        expect(a.accrueAmount + b.accrueAmount).toEqual(available - 2n * loan)
        const diff = a.accrueAmount - b.accrueAmount
        expect(diff < 0n ? -diff : diff).toBeLessThanOrEqual(1n)
        expect(a.accrueAmount).toBeGreaterThan(G(100000))
        // m and F stay as bid, and the thin collateral still covers them and the flat fine
        expect([a.minPayment, a.seatFee]).toEqual([m, F])
        expect(a.stakeAmount).toBeGreaterThanOrEqual(a.minPayment + (a.seatFee ?? 0n) + G(101))
    })

    // -----------------------------------------------------------------------------------------------
    // Criterion 8: settlement
    // -----------------------------------------------------------------------------------------------

    async function stakeOne(e: Env, opts: { collateral: bigint; seatFee: bigint }) {
        const round = await openRound(e, G(700000))
        const borrower = await e.blockchain.treasury('borrower')
        const loan = await e.treasury.getLoanAddress(borrower.address, round.until1)
        await bid(e, round, borrower, { loan: G(300000), seatFee: opts.seatFee, collateral: opts.collateral })
        await elect(e, round)
        const staked = await stakedOf(e, round, borrower.address)
        if (staked == null) throw new Error('not staked')
        return { round, borrower, loan, staked }
    }

    // Sets up recovery with the elector paying back the stake plus `delta`, then settles the round under
    // `code`, from the same snapshot each time it is called.
    async function settleUnder(e: Env, s: Awaited<ReturnType<typeof stakeOne>>, delta: bigint, code: Cell) {
        const credit = s.staked.loanAmount + s.staked.accrueAmount + s.staked.stakeAmount + delta
        const credits = Dictionary.empty(Dictionary.Keys.BigUint(256), Dictionary.Values.BigVarUint(4))
        credits.set(idOf(s.loan), credit)
        await e.blockchain.setShardAccount(
            e.electorAddress,
            createShardAccount({
                workchain: -1,
                address: e.electorAddress,
                code: electorCode,
                data: electorConfigToCell({
                    currentElection: createElectionConfig({ electAt: s.round.until1 }),
                    credits,
                }),
                balance: credit + G(1),
            }),
        )
        setConfig(e.blockchain, config.currentValidators, createVset(0n, 1n))
        await e.treasury.sendVsetChanged({ roundSince: s.round.until1 })
        setConfig(e.blockchain, config.currentValidators, createVset(1n, 2n))
        await e.treasury.sendVsetChanged({ roundSince: s.round.until1 })
        const state = await e.treasury.getTreasuryState()
        // Both runs use the loan code of the previous release, so the answers are the same to the nanoGRAM and only
        // the treasury code differs. The previous treasury code refuses a recover_stake_result that carries an
        // elector value, which this release's loan code appends; the current code settles an answer without one
        // with no fine charge, as it settles every loan of an older round.
        {
            const loanContract = await e.blockchain.getContract(s.loan)
            const shardAccount = loanContract.account
            const loanState = shardAccount.account?.storage.state
            if (loanState?.type !== 'active') throw new Error('no loan')
            loanState.state.code = previousLoanCode
            loanContract.account = shardAccount
        }
        if (code === previousCode) {
            // the code before the deposit pricing bundle cannot hold its loan_config blocks or record tails
            Object.assign(state, { lastMeasuredRate: -1n, previousMeasuredRate: -1n, margin: -1n, assumedFine: -1n })
            for (const key of state.participations.keys()) {
                const p = state.participations.get(key)
                if (p) state.participations.set(key, { ...p, rateP: undefined, weightW: undefined, gainG: undefined })
            }
        }
        const participation = state.participations.get(s.round.until1) ?? {}
        participation.stakeHeldUntil = 0n
        state.participations.set(s.round.until1, participation)
        await e.blockchain.setShardAccount(
            e.treasury.address,
            createShardAccount({
                workchain: 0,
                address: e.treasury.address,
                code,
                data: treasuryConfigToCell(state),
                balance: G(10),
            }),
        )
        const coinsBefore = (await e.treasury.getTreasuryState()).totalCoins
        const result = await e.treasury.sendFinishParticipation({ roundSince: s.round.until1 })
        const coinsAfter = (await e.treasury.getTreasuryState()).totalCoins
        expect(result.transactions).not.toHaveTransaction({ to: e.treasury.address, success: false })
        return {
            result,
            newCoins: coinsAfter - coinsBefore,
            seat: valueTo(result, e.recipient.address, op.takeSeatFee),
            burned: valueTo(
                result,
                Address.parse('EQDcjZDWvotoVE0X4HSdt2pR3b2sBZ4XikzSVSdPiqdQMLRK'),
                op.takeBorrowerFee,
            ),
            loanResult: valueTo(result, s.borrower.address, op.loanResult),
        }
    }

    it('should pay the recipient F as bid on a topped-up loan, the pool as before, and burn as the old code does', async () => {
        const e = await makeEnv({ poolFloorRate: 585938n, minSeatRate: 50000n, borrowerFee: 1000n })
        const s = await stakeOne(e, { collateral: G(2000), seatFee: G(30) })
        // the top-up is at most the loan itself, and leaves F and m as bid
        expect(s.staked.accrueAmount).toEqual(G(300000))
        expect(s.staked.seatFee).toEqual(G(30))
        expect(s.staked.minPayment).toEqual(floorFor(585938n, G(300000)))

        // the clock is pinned, so that both runs pay the same storage fees
        const at = Math.floor(Date.now() / 1000) + 10
        const snapshot = e.blockchain.snapshot()
        e.blockchain.now = at
        const now = await settleUnder(e, s, G(400), treasuryCode)
        await e.blockchain.loadFrom(snapshot)
        e.blockchain.now = at
        const old = await settleUnder(e, s, G(400), previousCode)

        expect(now.seat).toEqual(s.staked.seatFee)
        expect(now.result.transactions).toHaveTransaction({
            from: e.treasury.address,
            to: e.recipient.address,
            body: bodyOp(op.takeSeatFee),
            success: true,
        })
        // 97.25% of a 400 GRAM reward is above the pool's floor m (about 176), so the pool takes its share
        expect(now.newCoins).toBeGreaterThan(s.staked.minPayment)
        expect(now.newCoins).toBeBetween(G(389), G(390))
        // the settlement code is the old code's: every amount is the same for the same request
        expect([now.newCoins, now.burned, now.seat, now.loanResult]).toEqual([
            old.newCoins,
            old.burned,
            old.seat,
            old.loanResult,
        ])
        expect(now.burned).toBeGreaterThan(0n)
    })

    it('should pay the recipient only what is left after a punishment, the pool and the burn floor', async () => {
        const e = await makeEnv({ poolFloorRate: 585938n, minSeatRate: 50000n, borrowerFee: 1000n })
        const s = await stakeOne(e, { collateral: G(2000), seatFee: G(30) })
        // left after the punishment: 2000 - 1800 = 200, less m (about 176) and the burn floor: about 24
        const at = Math.floor(Date.now() / 1000) + 10
        const snapshot = e.blockchain.snapshot()
        e.blockchain.now = at
        const now = await settleUnder(e, s, -G(1800), treasuryCode)
        await e.blockchain.loadFrom(snapshot)
        e.blockchain.now = at
        const old = await settleUnder(e, s, -G(1800), previousCode)
        expect(now.seat).toBeGreaterThan(0n)
        expect(now.seat).toBeLessThan(s.staked.seatFee ?? 0n)
        expect(now.newCoins).toEqual(s.staked.minPayment)
        expect(now.burned).toEqual(G(1))
        expect(now.loanResult).toEqual(0n)
        expect([now.newCoins, now.burned, now.seat]).toEqual([old.newCoins, old.burned, old.seat])
    })

    // -----------------------------------------------------------------------------------------------
    // Criterion 9 and the revision half of criterion 15: the close ends every request
    // (docs/specs/2026-12-14-close-ends-revisions-and-halter-min-loan.md)
    // -----------------------------------------------------------------------------------------------

    it('should refuse every revision after the close with 201, the rate cap case included', async () => {
        // T = 400,000, so that the caps of 500,000 below stay caps of the borrower's own
        const e = await makeEnv({ poolFloorRate: 585938n, minSeatRate: 50000n, maxStake17: 400000 })
        const round = await openRound(e, G(900000))
        const a = await e.blockchain.treasury('revise-a')
        const b = await e.blockchain.treasury('revise-b')
        await bid(e, round, a, { loan: G(300000), seatFee: G(30), collateral: G(2000), maxStake: G(500000) })
        await bid(e, round, b, { loan: G(300000), seatFee: G(20), collateral: G(2000) })
        const before = await e.treasury.getLoanRequest(round.until1, a.address)
        const stateBefore = await e.treasury.getTreasuryState()
        pastClose(e, round)
        const refused = async (who: SandboxContract<TreasuryContract>, x: Bid) => {
            const r = await bid(e, round, who, x)
            expect(r.transactions).toHaveTransaction({
                from: who.address,
                to: e.treasury.address,
                success: false,
                exitCode: err.notAcceptingLoanRequests,
            })
            expect(r.transactions).toHaveTransaction({
                from: e.treasury.address,
                to: who.address,
                inMessageBounced: true,
            })
        }
        // a lower exact rate, a larger loan, a raised cap, a dropped cap, the same bid, a rise past a peer
        await refused(a, { loan: G(250000), seatFee: G('24.99'), collateral: 0n, maxStake: G(500000) })
        await refused(a, { loan: G(300001), seatFee: G(31), collateral: 0n, maxStake: G(500000) })
        await refused(a, { loan: G(300000), seatFee: G(30), collateral: 0n, maxStake: G(500001) })
        await refused(a, { loan: G(300000), seatFee: G(30), collateral: 0n, maxStake: 0n })
        await refused(a, { loan: G(300000), seatFee: G(30), collateral: 0n, maxStake: G(500000) })
        await refused(b, { loan: G(300000), seatFee: G(31), collateral: 0n })
        // at or above the rate cap: 201, not 109, since the close check comes first
        await refused(a, { loan: G(256000), seatFee: G(1000), collateral: 0n, maxStake: G(500000) })
        // nothing moved
        const request = await e.treasury.getLoanRequest(round.until1, a.address)
        expect(request).toEqual(before)
        const stateAfter = await e.treasury.getTreasuryState()
        expect([stateAfter.totalBorrowersStake, stateAfter.totalRequestFees]).toEqual([
            stateBefore.totalBorrowersStake,
            stateBefore.totalRequestFees,
        ])
    })

    it('should refuse a revision after the window changes, and keep the window changes and the late new bidder', async () => {
        const rPool = 585938n
        const e = await makeEnv({ poolFloorRate: rPool, minSeatRate: 50000n })
        const round = await openRound(e, G(900000))
        const a = await e.blockchain.treasury('reviser')
        await bid(e, round, a, { loan: G(300000), seatFee: G(30), collateral: G(2000) })
        const m0 = floorFor(rPool, G(300000))
        expect((await e.treasury.getLoanRequest(round.until1, a.address)).minPayment).toEqual(m0)
        pastClose(e, round)
        // past the close is the fee-change window: the minimum above a's rate
        const r1 = await e.treasury.sendSetSeatRate(e.governor.getSender(), {
            value: '0.1',
            minSeatRate: 200000n,
            recipient: e.recipient.address,
        })
        expect(r1.transactions).toHaveTransaction({ to: e.treasury.address, success: true })
        // the measured rates move with a settlement, so the floor of a later bid is not this request's
        const r2 = await e.treasury.sendSetDepositPricing(e.governor.getSender(), {
            value: '0.1',
            rates: { lastMeasuredRate: 900000n, previousMeasuredRate: 900000n },
        })
        expect(r2.transactions).toHaveTransaction({ to: e.treasury.address, success: true })
        // a revision to 250k at the same exact rate is refused, and the request keeps its pool floor
        const r3 = await bid(e, round, a, { loan: G(250000), seatFee: G(25), collateral: 0n })
        expect(r3.transactions).toHaveTransaction({
            from: a.address,
            to: e.treasury.address,
            success: false,
            exitCode: err.notAcceptingLoanRequests,
        })
        const after = await e.treasury.getLoanRequest(round.until1, a.address)
        expect(after.loanAmount).toEqual(G(300000))
        expect(after.seatFee).toEqual(G(30))
        expect(after.minPayment).toEqual(m0)
        // a new bidder after the close is refused, whatever its rate
        const late = await e.blockchain.treasury('late')
        const r4 = await bid(e, round, late, { loan: G(100000), seatFee: G(100), collateral: G(500) })
        expect(r4.transactions).toHaveTransaction({
            from: late.address,
            to: e.treasury.address,
            success: false,
            exitCode: err.notAcceptingLoanRequests,
        })
    })

    // -----------------------------------------------------------------------------------------------
    // Criteria 10 and 11: the setters
    // -----------------------------------------------------------------------------------------------

    it('should change the minimum seat rate only in the window, cap it, and let the recipient change at any time', async () => {
        const e = await makeEnv({ minSeatRate: 50000n })
        await openRound(e, 0n) // participate_since is hours away and there is no participation: no window
        const other = await e.blockchain.treasury('other-recipient')
        const outside = await e.treasury.sendSetSeatRate(e.governor.getSender(), {
            value: '0.1',
            minSeatRate: 60000n,
            recipient: e.recipient.address,
        })
        expect(outside.transactions).toHaveTransaction({
            to: e.treasury.address,
            success: false,
            exitCode: err.seatFeeChangeWindow,
        })
        // the recipient alone, outside the window
        const recipientOnly = await e.treasury.sendSetSeatRate(e.governor.getSender(), {
            value: '0.1',
            minSeatRate: 50000n,
            recipient: other.address,
        })
        expect(recipientOnly.transactions).toHaveTransaction({ to: e.treasury.address, success: true })
        let state = await e.treasury.getTreasuryState()
        expect(state.seatFeeRecipient?.equals(other.address)).toBe(true)
        expect(state.minSeatRate).toEqual(50000n)

        intoEmptyWindow(e)
        const tooHigh = await e.treasury.sendSetSeatRate(e.governor.getSender(), {
            value: '0.1',
            minSeatRate: 1000001n,
            recipient: other.address,
        })
        expect(tooHigh.transactions).toHaveTransaction({
            to: e.treasury.address,
            success: false,
            exitCode: err.invalidParameters,
        })
        const byHalter = await e.treasury.sendSetSeatRate(e.halter.getSender(), {
            value: '0.1',
            minSeatRate: 60000n,
            recipient: other.address,
        })
        expect(byHalter.transactions).toHaveTransaction({
            to: e.treasury.address,
            success: false,
            exitCode: err.accessDenied,
        })
        const inside = await e.treasury.sendSetSeatRate(e.governor.getSender(), {
            value: '0.1',
            minSeatRate: 1000000n,
            recipient: other.address,
        })
        expect(inside.transactions).toHaveTransaction({ to: e.treasury.address, success: true })
        state = await e.treasury.getTreasuryState()
        expect(state.minSeatRate).toEqual(1000000n)
        expect(state.seatFee).toEqual(0n)
    })

    it('should change the loan size limits only outside the window, and refuse set_auction_floors_v2', async () => {
        const e = await makeEnv({ poolFloorRate: 585938n })
        await openRound(e, 0n)
        const set = (minLoan: bigint, maxStakeLimit = 0n) =>
            e.treasury.sendSetLoanLimits(e.governor.getSender(), { value: '0.1', minLoan, maxStakeLimit })
        const limits = await set(280000n)
        expect(limits.transactions).toHaveTransaction({ to: e.treasury.address, success: true })
        let state = await e.treasury.getTreasuryState()
        expect([state.minRequestStake, state.maxStakeLimit]).toEqual([280000n, 0n])
        expect(state.minEfficiency).toEqual(0n)

        const capBelowStake = await set(280000n, 1000n)
        expect(capBelowStake.transactions).toHaveTransaction({
            to: e.treasury.address,
            success: false,
            exitCode: err.invalidParameters,
        })

        intoEmptyWindow(e)
        // inside the window a change of either loan size limit is refused, a lowering included; the same pair as
        // stored is no change
        for (const [minLoan, maxStakeLimit] of [
            [280001n, 0n],
            [279999n, 0n],
            [280000n, 3000000n],
        ] as const) {
            const changed = await set(minLoan, maxStakeLimit)
            expect(changed.transactions).toHaveTransaction({
                to: e.treasury.address,
                success: false,
                exitCode: err.seatFeeChangeWindow,
            })
        }
        const same = await set(280000n)
        expect(same.transactions).toHaveTransaction({ to: e.treasury.address, success: true })
        // the retired setter is refused inside the window and outside it
        const retired = await e.treasury.sendSetAuctionFloorsV2(e.governor.getSender(), {
            value: '0.1',
            poolFloorRate: 600000n,
            minRequestStake: 280000n,
            maxStakeLimit: 0n,
        })
        expect(retired.transactions).toHaveTransaction({
            to: e.treasury.address,
            success: false,
            exitCode: err.invalidOp,
        })
        state = await e.treasury.getTreasuryState()
        expect([state.minRequestStake, state.maxStakeLimit]).toEqual([280000n, 0n])
    })

    // -----------------------------------------------------------------------------------------------
    // Criterion 15: the decision reads config 40 as it stands
    // -----------------------------------------------------------------------------------------------

    it('should recompute the room from config 40 at decide time, and give A = 0 when even no top-up fits', async () => {
        const rPool = 585938n
        const T = G(500000)
        const thinLoan = G(300000)
        const thickLoan = G(200000)
        const F = G(15)
        const thickF = G(10)
        const run = async (raisedFlat: bigint | null) => {
            const e = await makeEnv({ poolFloorRate: rPool, minSeatRate: 50000n, maxStake17: 500000 })
            const round = await openRound(e, G(900000))
            const thin = await e.blockchain.treasury('thin')
            const thick = await e.blockchain.treasury('thick')
            const m = floorFor(rPool, thinLoan)
            // 30 GRAM over what the request check needs; T binds this loan's room, so it is water-filled first
            const thinStake = m + F + G(101) + G(30)
            await bid(e, round, thin, { loan: thinLoan, seatFee: F, collateral: thinStake })
            await bid(e, round, thick, { loan: thickLoan, seatFee: thickF, collateral: G(1000) })
            const p: Punishment | null =
                raisedFlat == null
                    ? null
                    : { flat: raisedFlat, prop: 0n, sevFlat: 256n, sevProp: 256n, longFlat: 256n, longProp: 256n }
            if (p != null) setConfig(e.blockchain, 40n, punishmentCell(p))
            const available = await electStepping(e, round)
            const a = await stakedOf(e, round, thin.address)
            const b = await stakedOf(e, round, thick.address)
            if (a == null || b == null) throw new Error('both loans should be staked')
            const expected = model(
                [
                    {
                        addr: idOf(thin.address),
                        loan: thinLoan,
                        stake: thinStake,
                        m,
                        seatFee: F,
                        burn: 0n,
                        maxStake: 0n,
                    },
                    {
                        addr: idOf(thick.address),
                        loan: thickLoan,
                        stake: G(1000),
                        m: floorFor(rPool, thickLoan),
                        seatFee: thickF,
                        burn: 0n,
                        maxStake: 0n,
                    },
                ],
                available,
                p,
                T,
            )
            expect(a.accrueAmount).toEqual(expected.result.get(idOf(thin.address))?.accrue)
            expect(b.accrueAmount).toEqual(expected.result.get(idOf(thick.address))?.accrue)
            expect([a.minPayment, a.seatFee]).toEqual([m, F])
            return { a, b, thinStake }
        }
        // config 40 rose by 20 GRAM after the bid: the collateral still covers the flat fine, which does not
        // grow with the stake, so the thin loan takes its whole room, T - L - S
        const moderate = await run(G(121))
        expect(moderate.a.accrueAmount).toEqual(T - thinLoan - moderate.thinStake)
        // config 40 rose by 40 GRAM: the collateral no longer covers even the loan alone, so A = 0 and its
        // share flows to the other winner, which takes its whole room, A = L
        const steep = await run(G(141))
        expect(steep.a.accrueAmount).toEqual(0n)
        expect(steep.b.accrueAmount).toEqual(thickLoan)
    })
})
