import { compile } from '@ton/blueprint'
import { Blockchain, SandboxContract, SendMessageResult, TreasuryContract, createShardAccount } from '@ton/sandbox'
import { Address, Cell, Dictionary, Message, beginCell, toNano } from '@ton/core'
import {
    bodyOp,
    compileTreasuryWithDecideBatch,
    createNewStakeMsg,
    createVset,
    getElector,
    logTotalFees,
    measuredFloorFor,
    measuredRatesForFloor,
    setConfig,
    updateFeeConfig,
} from './helper'
import { config, op } from '../wrappers/common'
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
import { burnerAddress } from '../wrappers/burner'

// The share-only leftover top-up: the top-up owes the pool its share of the reward and nothing else, so m
// and F stay as bid, and the room is min(C, L + S + L) - L - S, all or nothing against the fine when a
// proportional fine part is in force. See docs/specs/2026-12-12-leftover-top-up-share-only.md; each test
// names the acceptance criterion it proves.

const G = (n: number | string) => toNano(String(n))
const two32 = 1n << 32n
const billion = 1_000_000_000n
const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b
const min = (a: bigint, b: bigint) => (a < b ? a : b)
const max = (a: bigint, b: bigint) => (a > b ? a : b)

// config 40 with the given flat fine and proportional part, both multipliers 1.0, the medium values unused
function punishmentCell(flat: bigint, prop: bigint): Cell {
    return beginCell()
        .storeUint(1, 8)
        .storeCoins(flat)
        .storeUint(prop, 32)
        .storeUint(256, 16)
        .storeUint(256, 16)
        .storeUint(0, 16)
        .storeUint(0, 16)
        .storeUint(256, 16)
        .storeUint(256, 16)
        .storeUint(0, 16)
        .storeUint(0, 16)
        .storeUint(0, 16)
        .endCell()
}

// P_e(x) = min(x, phi + floor(x * f_e / 2^32))
const fine = (x: bigint, flat: bigint, part: bigint) => min(x, flat + (x * part) / two32)

// The least collateral S with S >= m + b + F + P_e(L + S + extra): `extra` is the top-up the fine is sized on
// (L for a loan whose room is the loan itself, 0 for the request check).
function edgeCollateral(loan: bigint, owed: bigint, flat: bigint, part: bigint, extra: bigint): bigint {
    let s = owed + flat
    for (;;) {
        const need = owed + fine(loan + s + extra, flat, part)
        if (s >= need) return s
        s = need
    }
}

interface ModelLoan {
    addr: bigint
    loan: bigint
    stake: bigint
    m: bigint
    seatFee: bigint
    burn: bigint
    maxStake: bigint
}

// The room of Decision 2, written out independently of the contract
function room(r: ModelLoan, T: bigint, flat: bigint, part: bigint): bigint {
    const C = r.maxStake !== 0n ? min(r.maxStake, T) : T
    const roomX = max(0n, min(C, r.loan + r.stake + r.loan) - r.loan - r.stake)
    if (part === 0n) return roomX
    return r.stake - r.m - r.burn - r.seatFee >= fine(r.loan + r.stake + roomX, flat, part) ? roomX : 0n
}

// The water-fill over the accepted loans, with the exact check of Decision 3. `keyPart` and `keyFlat` are the
// settings the keys were computed with (a decide chain split across a config change), `part` and `flat` the
// ones of the message that hands out the top-up.
function waterFill(
    accepted: ModelLoan[],
    left: bigint,
    T: bigint,
    s: { flat: bigint; part: bigint; keyFlat?: bigint; keyPart?: bigint },
) {
    const keyOf = (r: ModelLoan) => (room(r, T, s.keyFlat ?? s.flat, s.keyPart ?? s.part) * two32) / r.loan
    const order = [...accepted].sort((x, y) => {
        const kx = keyOf(x)
        const ky = keyOf(y)
        if (kx !== ky) return kx < ky ? -1 : 1
        return x.addr < y.addr ? -1 : 1
    })
    let allocated = order.reduce((a, r) => a + r.loan, 0n)
    const result = new Map<bigint, bigint>()
    for (const r of order) {
        const accrue = min((left * r.loan) / allocated, room(r, T, s.flat, s.part))
        allocated -= r.loan
        if (accrue > 0n && r.stake >= r.m + r.burn + r.seatFee + fine(r.loan + accrue + r.stake, s.flat, s.part)) {
            left -= accrue
            result.set(r.addr, accrue)
        } else {
            result.set(r.addr, 0n)
        }
    }
    return { result, left }
}

describe('Leftover top-up', () => {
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
    let recipient: SandboxContract<TreasuryContract>
    let treasury: SandboxContract<Treasury>
    let parent: SandboxContract<Parent>
    let fees: TreasuryFees
    let electorAddress: Address

    interface Options {
        // the minimum loan in whole GRAM; T = 4.5 times it
        minLoan?: bigint
        // the pool floor follows the measured rates now: this seeds both with the rate that gives this floor rate
        poolFloorRate?: bigint
        borrowerFee?: bigint
        governanceFee?: bigint
    }

    async function deploy(opts: Options = {}) {
        blockchain = await Blockchain.create()
        blockchain.libs = blockchainLibs
        updateFeeConfig(blockchain)
        // config 17: min_stake 10,000, max_stake 10,000,000, max_stake_factor 4.5
        setConfig(
            blockchain,
            17n,
            beginCell()
                .storeCoins(G(10000))
                .storeCoins(G(10000000))
                .storeCoins(G(75000000))
                .storeUint(294912, 32)
                .endCell(),
        )
        halter = await blockchain.treasury('halter')
        governor = await blockchain.treasury('governor')
        recipient = await blockchain.treasury('seat-fee-recipient')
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
                    governanceFee: opts.governanceFee ?? 4096n,
                    minRequestStake: opts.minLoan ?? 680000n,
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
                    midRate: 1_000_000_000n,
                    midRound: 0n,
                    ...(opts.poolFloorRate === undefined ? {} : measuredRatesForFloor(opts.poolFloorRate)),
                    minSeatRate: 0n,
                    seatFeeRecipient: recipient.address,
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
        await deploy()
    })

    const U32_MAX = (1n << 32n) - 1n

    async function setFine(who: SandboxContract<TreasuryContract>, finePart: bigint) {
        return treasury.sendSetAssumedFine(who.getSender(), { value: '1', finePart, queryId: 7n })
    }

    function setterOk(result: SendMessageResult, from: Address) {
        expect(result.transactions).toHaveTransaction({
            from,
            to: treasury.address,
            body: bodyOp(op.setAssumedFine),
            success: true,
        })
        // the excess comes back to the sender
        expect(result.transactions).toHaveTransaction({
            from: treasury.address,
            to: from,
            body: bodyOp(op.gasExcess),
        })
    }

    function setterRefused(result: SendMessageResult, from: Address) {
        expect(result.transactions).toHaveTransaction({
            from,
            to: treasury.address,
            body: bodyOp(op.setAssumedFine),
            success: false,
            exitCode: 103, // err::access_denied
        })
    }

    it('should let the governor store any value, and the halter only a higher one', async () => {
        const stranger = await blockchain.treasury('stranger')
        expect((await treasury.getTreasuryState()).assumedFine).toEqual(0n)
        const before = await treasury.getTreasuryState()
        const rest = (s: typeof before) => [
            s.governanceFee,
            s.borrowerFee,
            s.rewardShare,
            s.minRequestStake,
            s.poolFloorRate,
        ]

        setterOk(await setFine(governor, 5000n), governor.address)
        expect((await treasury.getTreasuryState()).assumedFine).toEqual(5000n)
        // the governor may lower it, and store the largest value
        setterOk(await setFine(governor, 100n), governor.address)
        expect((await treasury.getTreasuryState()).assumedFine).toEqual(100n)
        setterOk(await setFine(governor, U32_MAX), governor.address)
        expect((await treasury.getTreasuryState()).assumedFine).toEqual(U32_MAX)
        setterOk(await setFine(governor, 0n), governor.address)
        expect((await treasury.getTreasuryState()).assumedFine).toEqual(0n)

        // the halter: only a value above the stored one
        setterOk(await setFine(halter, 1n), halter.address)
        expect((await treasury.getTreasuryState()).assumedFine).toEqual(1n)
        setterOk(await setFine(halter, U32_MAX), halter.address)
        expect((await treasury.getTreasuryState()).assumedFine).toEqual(U32_MAX)
        // equal and lower values are refused and change nothing
        setterRefused(await setFine(halter, U32_MAX), halter.address)
        setterOk(await setFine(governor, 777n), governor.address)
        setterRefused(await setFine(halter, 777n), halter.address)
        setterRefused(await setFine(halter, 776n), halter.address)
        expect((await treasury.getTreasuryState()).assumedFine).toEqual(777n)

        // anyone else is refused, whatever the value
        setterRefused(await setFine(stranger, 778n), stranger.address)
        setterRefused(await setFine(stranger, 0n), stranger.address)
        const after = await treasury.getTreasuryState()
        expect(after.assumedFine).toEqual(777n)

        // the other loan settings are as they were
        expect(rest(after)).toEqual(rest(before))
    })

    it('should be kept by the other setters', async () => {
        setterOk(await setFine(governor, 4242n), governor.address)
        await treasury.sendSetRewardShare(governor.getSender(), { value: '1', newRewardShare: 1000n })
        // a round that started just now: a change of the minimum loan lands only outside the fee-change window
        const times = await treasury.getTimes()
        const electedFor = times.nextRoundSince - times.currentRoundSince
        setConfig(blockchain, config.currentValidators, createVset(nowSec() - 100n, nowSec() - 100n + electedFor))
        await treasury.sendSetLoanLimits(governor.getSender(), { value: '1', minLoan: 660000n, maxStakeLimit: 0n })
        await treasury.sendSetBorrowerFee(governor.getSender(), { value: '1', newBorrowerFee: 5n })
        const state = await treasury.getTreasuryState()
        expect([state.assumedFine, state.rewardShare, state.minRequestStake, state.borrowerFee]).toEqual([
            4242n,
            1000n,
            660000n,
            5n,
        ])
    })
    // -----------------------------------------------------------------------------------------------
    // The decision: a minimum loan of 100,000 GRAM, so T = 450,000 GRAM; config 17's min_stake is 10,000
    // -----------------------------------------------------------------------------------------------

    const T = G(450000)
    const rPool = 585938n
    const F = G(10)
    const burn = G(1) // fee::min_burn, with a non-zero borrower fee
    const mOf = (loan: bigint) => measuredFloorFor(rPool, loan)
    const idOf = (a: Address) => BigInt('0x' + a.hash.toString('hex'))
    const nowSec = () => BigInt(blockchain.now ?? Math.floor(Date.now() / 1000))
    const deployRated = () => deploy({ minLoan: 100000n, poolFloorRate: rPool, borrowerFee: 1000n, governanceFee: 0n })

    // a request with its stake message as a hash, so that two reads of the same request compare equal
    const plain = (r: Request) => ({ ...r, newStakeMsg: r.newStakeMsg.hash().toString('hex') })

    function must<V>(value: V | undefined): V {
        if (value === undefined) throw new Error('expected a value')
        return value
    }

    interface Round {
        times: Awaited<ReturnType<Treasury['getTimes']>>
        electedFor: bigint
        until1: bigint
    }

    async function openRound(deposit: bigint): Promise<Round> {
        const times = await treasury.getTimes()
        const electedFor = times.nextRoundSince - times.currentRoundSince
        const since1 = nowSec()
        const until1 = since1 + electedFor
        setConfig(blockchain, config.currentValidators, createVset(since1, until1))
        const staker = await blockchain.treasury('staker', { balance: deposit + G(10) })
        await treasury.sendDepositCoins(staker.getSender(), { value: deposit + fees.depositCoinsFee })
        await blockchain.setShardAccount(
            electorAddress,
            createShardAccount({
                workchain: -1,
                address: electorAddress,
                code: electorCode,
                data: electorConfigToCell({ currentElection: createElectionConfig({ electAt: until1 }) }),
                balance: G(1),
            }),
        )
        return { times: await treasury.getTimes(), electedFor, until1 }
    }

    interface Bid {
        loan: bigint
        collateral: bigint
        seatFee?: bigint
        maxStake?: bigint
    }

    // One accepted bid; the borrower's collateral is exactly `collateral`.
    async function bid(round: Round, name: string, b: Bid) {
        const borrower = await blockchain.treasury(name)
        const loan = await treasury.getLoanAddress(borrower.address, round.until1)
        const result = await treasury.sendRequestLoanV2(borrower.getSender(), {
            value: b.collateral + fees.requestLoanFee,
            roundSince: round.until1,
            loanAmount: b.loan,
            seatFee: b.seatFee ?? F,
            maxStake: b.maxStake ?? 0n,
            newStakeMsg: await createNewStakeMsg(loan, round.until1),
        })
        expect(result.transactions).toHaveTransaction({
            from: borrower.address,
            to: treasury.address,
            body: bodyOp(op.requestLoanV2),
            success: true,
        })
        const request = await treasury.getLoanRequest(round.until1, borrower.address)
        expect(request.stakeAmount).toEqual(b.collateral)
        return {
            borrower,
            model: {
                addr: idOf(borrower.address),
                loan: b.loan,
                stake: b.collateral,
                m: request.minPayment,
                seatFee: b.seatFee ?? F,
                burn,
                maxStake: request.maxStake,
            },
        }
    }

    // Writes `state` back as the treasury's data, keeping its code (or `code`) and balance.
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

    const isOp = (body: Cell | undefined, opcode: number) =>
        body != null && body.beginParse().remainingBits >= 32 && body.beginParse().loadUint(32) === opcode

    // participate_in_election, stepping through its chain. `available` lowers the amount distribute made
    // available to the value it returns, so a test can set the leftover exactly; `between` runs after the
    // first decide message, before the next one.
    async function decide(round: Round, hooks: { available?: (v: bigint) => bigint; between?: () => void } = {}) {
        const since2 = nowSec() - round.times.participateSince + round.times.currentRoundSince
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
        let available = (await treasury.getParticipation(round.until1)).totalStaked ?? 0n
        if (hooks.available != null) {
            const v = hooks.available(available)
            expect(v).toBeLessThanOrEqual(available)
            const state = await treasury.getTreasuryState()
            const p = must(state.participations.get(round.until1))
            p.totalStaked = v
            await rewrite(state)
            available = v
        }
        let decides = 0
        for (;;) {
            const n = await iter.next()
            if (n.done === true) break
            expect(n.value.description.type === 'generic' && n.value.description.aborted).toBe(false)
            if (isOp(n.value.inMessage?.body, op.decideLoanRequests)) {
                decides += 1
                if (decides === 1) hooks.between?.()
            }
        }
        const staked = (await treasury.getParticipation(round.until1)).staked
        return { available, decides, staked }
    }

    function valueTo(result: SendMessageResult, to: Address, opcode: number): bigint {
        for (const t of result.transactions) {
            const info = t.inMessage?.info
            if (info?.type !== 'internal' || !info.dest.equals(to)) continue
            if (isOp(t.inMessage?.body, opcode)) return info.value.coins
        }
        return 0n
    }

    // The elector pays the loan back its stake plus `delta`, and the round settles.
    async function settle(round: Round, borrower: Address, staked: Request, delta: bigint) {
        const loan = await treasury.getLoanAddress(borrower, round.until1)
        const credit = staked.loanAmount + staked.accrueAmount + staked.stakeAmount + delta
        const credits = Dictionary.empty(Dictionary.Keys.BigUint(256), Dictionary.Values.BigVarUint(4))
        credits.set(idOf(loan), credit)
        await blockchain.setShardAccount(
            electorAddress,
            createShardAccount({
                workchain: -1,
                address: electorAddress,
                code: electorCode,
                data: electorConfigToCell({
                    currentElection: createElectionConfig({ electAt: round.until1 }),
                    credits,
                }),
                balance: credit + G(1),
            }),
        )
        setConfig(blockchain, config.currentValidators, createVset(0n, 1n))
        await treasury.sendVsetChanged({ roundSince: round.until1 })
        setConfig(blockchain, config.currentValidators, createVset(1n, 2n))
        await treasury.sendVsetChanged({ roundSince: round.until1 })
        const state = await treasury.getTreasuryState()
        must(state.participations.get(round.until1)).stakeHeldUntil = 0n
        await rewrite(state)
        const before = await treasury.getTreasuryState()
        const result = await treasury.sendFinishParticipation({ roundSince: round.until1 })
        const after = await treasury.getTreasuryState()
        expect(result.transactions).not.toHaveTransaction({ to: treasury.address, success: false })
        return {
            result,
            before,
            after,
            newCoins: after.totalCoins - before.totalCoins,
            seat: valueTo(result, recipient.address, op.takeSeatFee),
            burned: valueTo(result, burnerAddress(), op.takeBorrowerFee),
            back: valueTo(result, borrower, op.loanResult),
            fromLoan: valueTo(result, treasury.address, op.recoverStakeResult),
        }
    }

    // Every loan with a top-up is covered: S >= m + b + F + P_e(L + A + S).
    function expectCovered(staked: Dictionary<bigint, Request> | undefined, flat: bigint, part: bigint) {
        for (const r of staked?.values() ?? []) {
            if (r.accrueAmount === 0n) continue
            expect(r.stakeAmount).toBeGreaterThanOrEqual(
                r.minPayment +
                    burn +
                    (r.seatFee ?? 0n) +
                    fine(r.loanAmount + r.accrueAmount + r.stakeAmount, flat, part),
            )
        }
    }

    function lentOf(staked: Dictionary<bigint, Request> | undefined): bigint {
        let lent = 0n
        for (const r of staked?.values() ?? []) lent += r.loanAmount + r.accrueAmount
        return lent
    }

    // Criteria 1 and 2
    it('should top up a loan at the edge of the request check in full, and lend it alone once config 40 rose', async () => {
        const run = async (raise: boolean) => {
            await deployRated()
            const round = await openRound(G(500000))
            const edgeLoan = G(300000)
            // S = m + b + F + P(L + S), with config 40 absent (101 GRAM flat)
            const edge = await bid(round, 'edge', {
                loan: edgeLoan,
                collateral: mOf(edgeLoan) + burn + F + G(101),
                maxStake: G(500000),
            })
            const thick = await bid(round, 'thick', { loan: G(100000), collateral: G(1000) })
            if (raise) setConfig(blockchain, 40n, punishmentCell(G(150), 0n))
            const { available, staked } = await decide(round, { available: () => G(490000) })
            const expected = waterFill([edge.model, thick.model], available - G(400000), T, {
                flat: raise ? G(150) : G(101),
                part: 0n,
            })
            const e = must(staked?.get(edge.model.addr))
            const t = must(staked?.get(thick.model.addr))
            expect(e.accrueAmount).toEqual(expected.result.get(edge.model.addr))
            expect(t.accrueAmount).toEqual(expected.result.get(thick.model.addr))
            // nothing idle: the thick loan has room for all of it
            expect(lentOf(staked)).toEqual(available)
            // m and F are stored as bid, whatever the top-up. The pending take is each loan's k, the round's
            // pricing rate on the loan as stored with its top-up, never below m
            // (docs/specs/2026-12-12-deposit-price-from-recent-rewards.md)
            expect([e.loanAmount, e.minPayment, e.seatFee]).toEqual([edgeLoan, edge.model.m, F])
            expect([t.loanAmount, t.minPayment, t.seatFee]).toEqual([G(100000), thick.model.m, F])
            const p = must((await treasury.getTreasuryState()).participations.get(round.until1))
            const k = (r: Request) =>
                max(
                    r.minPayment,
                    ceilDiv(
                        must(p.rateP) * (r.loanAmount + r.accrueAmount) * (65535n - r.borrowerRewardShare),
                        65535n * billion,
                    ),
                )
            expect(p.pendingTake).toEqual(k(e) + k(t))
            return { e, t }
        }
        const flat = await run(false)
        // the edge loan gets its proportional share: 90,000 * 3/4
        expect(flat.e.accrueAmount).toEqual(G(67500))
        expect(flat.t.accrueAmount).toEqual(G(22500))
        // config 40 rose by 49 GRAM since the bid: even no top-up fits, so the edge loan is lent L alone and its
        // share goes to the thick loan after it
        const raised = await run(true)
        expect(raised.e.accrueAmount).toEqual(0n)
        expect(raised.t.accrueAmount).toEqual(G(90000))
    })

    async function stakeOne() {
        await deployRated()
        const round = await openRound(G(200000))
        const b = await bid(round, 'borrower', { loan: G(100000), collateral: G(1000) })
        const { staked } = await decide(round, { available: () => G(150000) })
        const s = must(staked?.get(b.model.addr))
        expect(s.accrueAmount).toEqual(G(50000))
        expect([s.minPayment, s.seatFee]).toEqual([b.model.m, F])
        return { round, borrower: b.borrower.address, staked: s, m: b.model.m }
    }

    // Criterion 3
    it('should settle a topped-up round: the pool its share of the whole reward, the recipient F, the borrower the rest', async () => {
        const s = await stakeOne()
        const r = await settle(s.round, s.borrower, s.staked, G(2000))
        // the pool's share of the reward that reached the treasury: 2,000 GRAM, and under one more that the
        // harness's elector adds with the unspent confirmation
        const share = (reward: bigint) => (reward * (65535n - 1799n)) / 65535n
        expect(r.newCoins).toBeBetween(share(G(2000)), share(G(2001)))
        expect(r.newCoins).toBeGreaterThan(s.m)
        // the borrower gets the rest back with its collateral, less the forwarding fee of that message
        expect(r.back).toBeBetween(
            G(1000) + G(2000) - r.newCoins - r.seat - r.burned - G(1),
            G(1000) + G(2001) - r.newCoins - r.seat - r.burned,
        )
        expect(r.seat).toEqual(F)
        expect(r.burned).toEqual(burn)
        expect(r.after.deficit).toEqual(0n)
    })

    // Criterion 4
    it('should take m on L from a rejected topped-up stake, charge F, and bring the top-up back in full', async () => {
        const s = await stakeOne()
        const r = await settle(s.round, s.borrower, s.staked, 0n)
        expect(r.fromLoan).toBeGreaterThanOrEqual(s.staked.loanAmount + s.staked.accrueAmount + s.staked.stakeAmount)
        expect(r.newCoins).toEqual(s.m)
        expect(r.seat).toEqual(F)
        expect(r.after.deficit).toEqual(0n)
    })

    // Criterion 8
    it('should leave no deficit when a topped-up loan sized under an assumed fine is punished by that fine', async () => {
        await deployRated()
        const part = two32 / 1000n
        setterOk(await setFine(governor, part), governor.address)
        const round = await openRound(G(300000))
        const loan = G(100000)
        const owed = mOf(loan) + burn + F
        const b = await bid(round, 'b', { loan, collateral: edgeCollateral(loan, owed, G(101), part, loan) })
        const { staked } = await decide(round, { available: () => G(250000) })
        const s = must(staked?.get(b.model.addr))
        expect(s.accrueAmount).toEqual(loan)
        const penalty = fine(s.loanAmount + s.accrueAmount + s.stakeAmount, G(101), part)
        const r = await settle(round, b.borrower.address, s, -penalty)
        expect(r.after.deficit).toEqual(0n)
        // L + A came back in full, and the pool took m on top
        expect(r.fromLoan).toBeGreaterThanOrEqual(s.loanAmount + s.accrueAmount + s.stakeAmount - penalty)
        expect(r.newCoins).toEqual(b.model.m)
    })

    // Criteria 5 and 14
    it('should cap a top-up at T - L - S for a bid with no cap or a cap above T, and keep the rest on the treasury', async () => {
        await deployRated()
        const round = await openRound(G(1000000))
        const none = await bid(round, 'none', { loan: G(300000), collateral: G(1000) })
        const above = await bid(round, 'above', { loan: G(300000), collateral: G(1000), maxStake: G(600000) })
        expect(above.model.maxStake).toEqual(G(600000))
        const { available, staked } = await decide(round, { available: () => G(900000) })
        // each is offered 150,000 and takes T - L - S = 149,000
        expect(must(staked?.get(none.model.addr)).accrueAmount).toEqual(T - G(301000))
        expect(must(staked?.get(above.model.addr)).accrueAmount).toEqual(T - G(301000))
        // both at their limit: the rest stays on the treasury
        expect(available - lentOf(staked)).toEqual(G(2000))
    })

    // Criterion 5
    it('should give no top-up, and no throw, to a request whose L + S is above T at decide', async () => {
        await deployRated()
        const round = await openRound(G(600000))
        const over = await bid(round, 'over', { loan: G(300000), collateral: G(1000) })
        const small = await bid(round, 'small', { loan: G(100000), collateral: G(1000) })
        // the governor lowers the minimum loan after the bids: T = 60,000 * 4.5 = 270,000, under the first stake
        const cut = await treasury.sendSetLoanLimits(governor.getSender(), {
            value: '1',
            minLoan: 60000n,
            maxStakeLimit: 0n,
        })
        expect(cut.transactions).toHaveTransaction({ to: treasury.address, success: true })
        const { available, staked } = await decide(round, { available: () => G(500000) })
        const o = must(staked?.get(over.model.addr))
        expect([o.loanAmount, o.accrueAmount]).toEqual([G(300000), 0n])
        // the other loan takes the leftover up to its own room, A <= L
        expect(must(staked?.get(small.model.addr)).accrueAmount).toEqual(G(100000))
        expect(lentOf(staked)).toEqual(available)
    })

    // Criteria 6 and 14
    it('should cap every top-up at the loan itself', async () => {
        await deployRated()
        const round = await openRound(G(900000))
        const small = await bid(round, 'small', { loan: G(100000), collateral: G(1000) })
        const big = await bid(round, 'big', { loan: G(200000), collateral: G(1000) })
        const { available, staked } = await decide(round, { available: () => G(800000) })
        // offered 166,666 and 333,333, they take L: the minimum loan gets at most the minimum loan
        expect(must(staked?.get(small.model.addr)).accrueAmount).toEqual(G(100000))
        expect(must(staked?.get(big.model.addr)).accrueAmount).toEqual(G(200000))
        expect(available - lentOf(staked)).toEqual(G(200000))
    })

    // Criteria 7 and 9
    it('should give the whole room to a loan whose collateral covers P_e on it, and none to one a nanoGRAM short', async () => {
        await deployRated()
        const part = two32 / 1000n // 0.1% of the stake
        setterOk(await setFine(governor, part), governor.address)
        const round = await openRound(G(400000))
        const loan = G(100000)
        const owed = mOf(loan) + burn + F
        const edge = edgeCollateral(loan, owed, G(101), part, loan)
        // the request check reads config 40 alone (101 GRAM flat here), so both bids are accepted
        const covered = await bid(round, 'covered', { loan, collateral: edge })
        const short = await bid(round, 'short', { loan, collateral: edge - 1n })
        const { available, staked } = await decide(round, { available: () => G(350000) })
        const c = must(staked?.get(covered.model.addr))
        const s = must(staked?.get(short.model.addr))
        expect(c.accrueAmount).toEqual(loan)
        expect([s.loanAmount, s.accrueAmount]).toEqual([loan, 0n])
        expect(available - lentOf(staked)).toEqual(G(50000))
        expectCovered(staked, G(101), part)
    })

    // Criterion 9
    it('should size the room on config 40 when its part is above the assumed fine', async () => {
        await deployRated()
        const assumed = two32 / 1000n
        const network = (assumed * 3n) / 2n
        setterOk(await setFine(governor, assumed), governor.address)
        setConfig(blockchain, 40n, punishmentCell(G(101), network))
        const round = await openRound(G(400000))
        const loan = G(100000)
        const owed = mOf(loan) + burn + F
        const byNetwork = await bid(round, 'network', {
            loan,
            collateral: edgeCollateral(loan, owed, G(101), network, loan),
        })
        const byAssumed = await bid(round, 'assumed', {
            loan,
            collateral: edgeCollateral(loan, owed, G(101), assumed, loan),
        })
        const { staked } = await decide(round, { available: () => G(350000) })
        expect(must(staked?.get(byNetwork.model.addr)).accrueAmount).toEqual(loan)
        expect(must(staked?.get(byAssumed.model.addr)).accrueAmount).toEqual(0n)
        expectCovered(staked, G(101), network)
    })

    // Criteria 9 and 10
    it('should give no top-up at the largest assumed fine, take bids at the edge anyway, and never undo a top-up', async () => {
        await deployRated()
        setterOk(await setFine(governor, U32_MAX), governor.address)
        const round = await openRound(G(500000))
        const loan = G(100000)
        // the request check ignores the assumed fine: S = m + b + F + 101 is accepted
        const edge = await bid(round, 'edge', { loan, collateral: mOf(loan) + burn + F + G(101) })
        const thick = await bid(round, 'thick', { loan, collateral: G(50000) })
        const { available, staked } = await decide(round, { available: () => G(400000) })
        expect(must(staked?.get(edge.model.addr)).accrueAmount).toEqual(0n)
        expect(must(staked?.get(thick.model.addr)).accrueAmount).toEqual(0n)
        expect(available - lentOf(staked)).toEqual(G(200000))

        // a round decided with no assumed fine keeps its top-up when the halter then raises it
        await deployRated()
        const round2 = await openRound(G(300000))
        const b = await bid(round2, 'b', { loan, collateral: G(1000) })
        const before = await decide(round2, { available: () => G(150000) })
        expect(must(before.staked?.get(b.model.addr)).accrueAmount).toEqual(G(50000))
        setterOk(await setFine(halter, U32_MAX), halter.address)
        const after = (await treasury.getParticipation(round2.until1)).staked
        expect(plain(must(after?.get(b.model.addr)))).toEqual(plain(must(before.staked?.get(b.model.addr))))
    })

    // Criteria 11 and 14
    it('should water-fill three loans limited by collateral, by T and by A <= L, leaving nothing idle while one has room', async () => {
        const part = two32 / 1000n
        const run = async (leftover: bigint) => {
            await deployRated()
            setterOk(await setFine(governor, part), governor.address)
            const round = await openRound(G(1000000))
            const loan = G(100000)
            const thin = await bid(round, 'thin', {
                loan,
                collateral: edgeCollateral(loan, mOf(loan) + burn + F, G(101), part, loan) - 1n,
            })
            const capped = await bid(round, 'capped', { loan: G(300000), collateral: G(1000) })
            const loanSized = await bid(round, 'loan-sized', { loan, collateral: G(1000) })
            const { available, staked } = await decide(round, { available: () => G(500000) + leftover })
            const loans = [thin.model, capped.model, loanSized.model]
            const expected = waterFill(loans, leftover, T, { flat: G(101), part })
            for (const l of loans) expect(must(staked?.get(l.addr)).accrueAmount).toEqual(expected.result.get(l.addr))
            expect(available - lentOf(staked)).toEqual(expected.left)
            expectCovered(staked, G(101), part)
            return {
                thin: must(staked?.get(thin.model.addr)).accrueAmount,
                capped: must(staked?.get(capped.model.addr)).accrueAmount,
                loanSized: must(staked?.get(loanSized.model.addr)).accrueAmount,
                idle: available - lentOf(staked),
            }
        }
        // 220,000 left: the thin loan takes none, the capped one its 149,000, the third the rest
        expect(await run(G(220000))).toEqual({ thin: 0n, capped: G(149000), loanSized: G(71000), idle: 0n })
        // 400,000 left: every loan at its limit, and the rest stays on the treasury
        expect(await run(G(400000))).toEqual({ thin: 0n, capped: G(149000), loanSized: G(100000), idle: G(151000) })
    })

    // Criterion 13
    it('should recompute the room when config 40 rises between two decide messages, leaving no loan short', async () => {
        const variant = await compileTreasuryWithDecideBatch(3)
        const part = two32 / 1000n
        const run = async (raise: boolean) => {
            await deployRated()
            const round = await openRound(G(800000))
            const edge = await bid(round, 'edge', {
                loan: G(300000),
                collateral: mOf(G(300000)) + burn + F + G(101),
            })
            const medium = await bid(round, 'medium', {
                loan: G(250000),
                collateral: mOf(G(250000)) + burn + F + G(200),
            })
            const thick = await bid(round, 'thick', { loan: G(100000), collateral: G(5000) })
            // three requests per message: the first message ranks them and keys them, the second tops them up
            await rewrite(null, variant)
            const { available, decides, staked } = await decide(round, {
                available: () => G(730000),
                between: raise
                    ? () => {
                          setConfig(blockchain, 40n, punishmentCell(G(150), part))
                      }
                    : undefined,
            })
            expect(decides).toEqual(2)
            const loans = [edge.model, medium.model, thick.model]
            const expected = waterFill(loans, available - G(650000), T, {
                flat: raise ? G(150) : G(101),
                part: raise ? part : 0n,
                keyFlat: G(101),
                keyPart: 0n,
            })
            for (const l of loans) {
                const s = must(staked?.get(l.addr))
                expect(s.loanAmount).toEqual(l.loan)
                expect(s.accrueAmount).toEqual(expected.result.get(l.addr))
            }
            expect(available - lentOf(staked)).toEqual(expected.left)
            expectCovered(staked, raise ? G(150) : G(101), raise ? part : 0n)
            return loans.map((l) => must(staked?.get(l.addr)).accrueAmount)
        }
        // keyed and topped up under the same config, every loan takes its share
        const same = await run(false)
        expect(same.every((a) => a > 0n)).toBe(true)
        // the rise: the edge loan fails even at A = 0, the medium one cannot cover the fine on its room, and both
        // are lent L alone; their shares go to the thick loan after them, and nothing is idle
        expect(await run(true)).toEqual([0n, 0n, G(80000)])
    })
})
