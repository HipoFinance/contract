import { compile } from '@ton/blueprint'
import {
    Blockchain,
    SandboxContract,
    SendMessageResult,
    TreasuryContract,
    createShardAccount,
    internal,
} from '@ton/sandbox'
import { Address, Cell, Dictionary, Message, beginCell, external, toNano } from '@ton/core'
import {
    bodyOp,
    compileTreasuryWithDecideBatch,
    createNewStakeMsg,
    createVset,
    emptyNewStakeMsg,
    getElector,
    measuredRatesForFloor,
    setConfig,
    updateFeeConfig,
} from './helper'
import { config, op } from '../wrappers/common'
import {
    Participation,
    ParticipationState,
    Request,
    Treasury,
    TreasuryFees,
    emptyDictionaryValue,
    participationDictionaryValue,
    requestDictionaryValue,
    treasuryConfigToCell,
} from '../wrappers/Treasury'
import { createElectionConfig, electorConfigToCell } from '../wrappers/elector-test/Elector'
import { Parent } from '../wrappers/Parent'
import { buildBlockchainLibraries, exportLibCode } from '../wrappers/Librarian'

// The deposit price from recent rewards: a round is priced at rho_p, fixed in distribute from the higher of
// the last two measured rates (never below the floor rate grossed up by the share) plus the margin; each
// loan adds k = max(m', ceil(rho_p * (L + A) * (65535 - b) / (65535 * 10^9))) to the round's pending take,
// and a settled round with measured loans measures G / W into last_measured_rate. See
// docs/specs/2026-12-12-deposit-price-from-recent-rewards.md; each test names the acceptance criteria it
// proves. The models below are written from the spec, not from the contract.

const G = (n: number | string) => toNano(String(n))
const billion = 1_000_000_000n
const RATE_MAX = (1n << 24n) - 1n
const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b
const min = (a: bigint, b: bigint) => (a < b ? a : b)
const max = (a: bigint, b: bigint) => (a > b ? a : b)

// the floor rate grossed up by the share, ceil(r_f * 65535 / (65535 - b_cfg))
const grossed = (rf: bigint, b: bigint) => ceilDiv(rf * 65535n, 65535n - b)
// Decision 2, with the floor following the measured rates (Decision 13): there is no floor term in the base
function pricingRate(s: { lastMeasuredRate: bigint; previousMeasuredRate: bigint; margin: bigint }): bigint {
    const base = max(s.lastMeasuredRate, s.previousMeasuredRate)
    return min(RATE_MAX, ceilDiv(base * (65535n + s.margin), 65535n))
}
// Decision 3
const kOf = (rateP: bigint, r: Request) =>
    max(
        r.minPayment,
        ceilDiv(rateP * (r.loanAmount + r.accrueAmount) * (65535n - r.borrowerRewardShare), 65535n * billion),
    )
// the weighted lent amount w
const wOf = (r: Request) => ((r.loanAmount + r.accrueAmount) * (65535n - r.borrowerRewardShare)) / 65535n
// Decision 1: the cap from rho_base, then the measured rate, kept within a tenth below the base as well
const lowestOf = (base: bigint) => (base === 0n ? 0n : ceilDiv(base * 9n, 10n))
const capOf = (base: bigint) => (base === 0n ? RATE_MAX : min(RATE_MAX, ceilDiv(base * 5n, 4n)))
const measured = (gain: bigint, weight: bigint, g: bigint, base: bigint) =>
    max(lowestOf(base), min(capOf(base), ceilDiv(gain * billion * 65535n, weight * (65535n - g))))

describe('Deposit Pricing', () => {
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

    let blockchain: Blockchain
    let halter: SandboxContract<TreasuryContract>
    let governor: SandboxContract<TreasuryContract>
    let recipient: SandboxContract<TreasuryContract>
    let treasury: SandboxContract<Treasury>
    let fees: TreasuryFees
    let electorAddress: Address
    let electedFor: bigint

    // r_f 585938 (about 586 GRAM per million), the share 1799, the governance fee 4096 (6.25%), and a minimum
    // loan of 100,000 GRAM (T = 450,000 with config 17 below) unless a test says otherwise
    const RF = 585938n
    const SHARE = 1799n
    const GFEE = 4096n
    const GF = grossed(RF, SHARE)
    // the rates every deploy starts with, whose pool floor is RF: both are GF
    const SEEDED = measuredRatesForFloor(RF, SHARE)

    interface Options {
        governanceFee?: bigint
        // the pool floor follows the measured rates now: this seeds both with the rate that gives this floor rate
        poolFloorRate?: bigint
        rewardShare?: bigint
    }

    async function deploy(opts: Options = {}) {
        blockchain = await Blockchain.create()
        blockchain.libs = blockchainLibs
        blockchain.now = 1_900_000_000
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
                    governanceFee: opts.governanceFee ?? GFEE,
                    minRequestStake: 100000n,
                    borrowerFee: 0n,
                    rewardShare: opts.rewardShare ?? SHARE,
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
                    ...measuredRatesForFloor(opts.poolFloorRate ?? RF, opts.rewardShare ?? SHARE),
                    minSeatRate: 0n,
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
        fees = await treasury.getTreasuryFees(0n)
        // read once from the initial config: a settled round leaves the validator set at (1, 2)
        const times = await treasury.getTimes()
        electedFor = times.nextRoundSince - times.currentRoundSince
        await treasury.sendWithdrawSurplus(governor.getSender(), { value: '10', destination: governor.address })
        electorAddress = getElector(blockchain)
    }

    const idOf = (a: Address) => BigInt('0x' + a.hash.toString('hex'))
    const nowSec = () => BigInt(blockchain.now ?? 0)
    const net = (p: bigint, g: bigint) => p - (p * g) / 65535n
    const isOp = (body: Cell | undefined, opcode: number) =>
        body != null && body.beginParse().remainingBits >= 32 && body.beginParse().loadUint(32) === opcode

    function must<V>(value: V | undefined | null): V {
        if (value == null) throw new Error('expected a value')
        return value
    }

    async function pricing(
        opts: { margin?: bigint; rates?: { lastMeasuredRate: bigint; previousMeasuredRate: bigint } },
        from = governor,
    ) {
        return treasury.sendSetDepositPricing(from.getSender(), { value: '1', queryId: 9n, ...opts })
    }

    async function settings() {
        const s = await treasury.getTreasuryState()
        return { lastMeasuredRate: s.lastMeasuredRate, previousMeasuredRate: s.previousMeasuredRate, margin: s.margin }
    }

    // Writes `state` back as the treasury's data, keeping its code (or `code`) and balance.
    async function rewrite(state: Awaited<ReturnType<Treasury['getTreasuryState']>> | null, code?: Cell, extra = 0n) {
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
                balance: c.balance + extra,
            }),
        )
    }

    // ---------------------------------------------------------------------------------------------
    // Rounds
    // ---------------------------------------------------------------------------------------------

    interface Round {
        times: Awaited<ReturnType<Treasury['getTimes']>>
        electedFor: bigint
        until: bigint
        borrowers: Map<string, SandboxContract<TreasuryContract>>
    }

    // A validation period starting now, with `deposit` paid in, so the next round can be bid on. Each call
    // moves the clock well past the last round, so rounds never share a round_since or a loan address.
    async function openRound(deposit: bigint): Promise<Round> {
        blockchain.now = Number(nowSec()) + 10_000_000
        const since = nowSec()
        const until = since + electedFor
        setConfig(blockchain, config.currentValidators, createVset(since, until))
        setConfig(blockchain, config.nextValidators, null)
        if (deposit > 0n) {
            const staker = await blockchain.treasury('staker', { balance: deposit + G(100) })
            await treasury.sendDepositCoins(staker.getSender(), { value: deposit + fees.depositCoinsFee })
        }
        await setElector(until)
        return { times: await treasury.getTimes(), electedFor, until, borrowers: new Map() }
    }

    async function setElector(electAt: bigint, credits?: Dictionary<bigint, bigint>, balance?: bigint) {
        await blockchain.setShardAccount(
            electorAddress,
            createShardAccount({
                workchain: -1,
                address: electorAddress,
                code: electorCode,
                data: electorConfigToCell({ currentElection: createElectionConfig({ electAt }), credits }),
                balance: balance ?? G(1),
            }),
        )
    }

    interface Bid {
        loan: bigint
        collateral: bigint
        seatFee?: bigint
        maxStake?: bigint
        // an unsigned new-stake message, which the elector returns at once
        unsigned?: boolean
    }

    async function bid(round: Round, name: string, b: Bid) {
        const borrower = await blockchain.treasury(name, { balance: G(10000000) })
        const loan = await treasury.getLoanAddress(borrower.address, round.until)
        const result = await treasury.sendRequestLoanV2(borrower.getSender(), {
            value: b.collateral + fees.requestLoanFee,
            roundSince: round.until,
            loanAmount: b.loan,
            seatFee: b.seatFee ?? G(10),
            maxStake: b.maxStake ?? 0n,
            newStakeMsg: b.unsigned === true ? emptyNewStakeMsg : await createNewStakeMsg(loan, round.until),
        })
        expect(result.transactions).toHaveTransaction({
            from: borrower.address,
            to: treasury.address,
            body: bodyOp(op.requestLoanV2),
            success: true,
        })
        round.borrowers.set(name, borrower)
        return borrower
    }

    // participate_in_election, stepping through its chain. `available` sets the amount distribute made
    // available; `between` runs after the first decide message, before the next one.
    async function decide(
        round: Round,
        hooks: { available?: (v: bigint) => bigint; between?: () => Promise<void> } = {},
    ) {
        const since = nowSec() - round.times.participateSince + round.times.currentRoundSince
        setConfig(blockchain, config.currentValidators, createVset(since, since + round.electedFor))
        setConfig(blockchain, config.nextValidators, null)
        const message: Message = {
            info: { type: 'external-in', dest: treasury.address, importFee: 0n },
            body: beginCell()
                .storeUint(op.participateInElection, 32)
                .storeUint(0, 64)
                .storeUint(round.until, 32)
                .endCell(),
        }
        const iter = await blockchain.sendMessageIter(message)
        await iter.next()
        if (hooks.available != null) {
            const state = await treasury.getTreasuryState()
            const p = must(state.participations.get(round.until))
            const v = hooks.available(p.totalStaked ?? 0n)
            expect(v).toBeLessThanOrEqual(p.totalStaked ?? 0n)
            p.totalStaked = v
            await rewrite(state)
        }
        let decides = 0
        for (;;) {
            const n = await iter.next()
            if (n.done === true) break
            expect(n.value.description.type === 'generic' && n.value.description.aborted).toBe(false)
            if (isOp(n.value.inMessage?.body, op.decideLoanRequests)) {
                decides += 1
                if (decides === 1) await hooks.between?.()
            }
        }
        // a round that lent nothing, or whose stakes all came back, may already be settled and gone
        const found = (await treasury.getTreasuryState()).participations.get(round.until)
        const p = found ?? {}
        return {
            p,
            found: found != null,
            decides,
            staked: p.staked ?? Dictionary.empty(Dictionary.Keys.BigUint(256), requestDictionaryValue),
        }
    }

    async function participation(round: Round): Promise<Participation> {
        return must((await treasury.getTreasuryState()).participations.get(round.until))
    }

    function stakedOf(round: Round, staked: Dictionary<bigint, Request>, name: string): Request {
        return must(staked.get(idOf(must(round.borrowers.get(name)).address)))
    }

    // The elector reward of a loan that earns the given yield per million of its whole stake. Loans of one round
    // that earn the same yield are never fined (Decision 9), whatever their sizes.
    function yieldOn(r: Request, perMillion: bigint): bigint {
        return ((r.loanAmount + r.accrueAmount + r.stakeAmount) * perMillion) / 1000000n
    }

    interface Repayment {
        incoming: bigint
        loan: bigint
        accrue: bigint
        newCoins: bigint
    }

    // The elector pays each named loan back its stake plus its delta, an optional gift reaches a loan
    // contract first, and the round goes through vset changes and finish_participation. Returns the logged
    // repayment of each loan, and the round's pending take after each answer and after each batch message.
    async function settle(
        round: Round,
        loans: { name: string; staked: Request; delta: bigint }[],
        gift?: { name: string; amount: bigint },
    ) {
        const credits = Dictionary.empty(Dictionary.Keys.BigUint(256), Dictionary.Values.BigVarUint(4))
        let total = 0n
        for (const l of loans) {
            const loan = await treasury.getLoanAddress(must(round.borrowers.get(l.name)).address, round.until)
            const c = l.staked.loanAmount + l.staked.accrueAmount + l.staked.stakeAmount + l.delta
            credits.set(idOf(loan), c)
            total += c
        }
        await setElector(round.until, credits, total + G(1))
        if (gift != null) {
            const gifter = await blockchain.treasury('gifter', { balance: gift.amount + G(100) })
            const loan = await treasury.getLoanAddress(must(round.borrowers.get(gift.name)).address, round.until)
            await gifter.send({
                to: loan,
                value: gift.amount,
                body: beginCell().storeUint(op.topUp, 32).storeUint(0, 64).endCell(),
            })
        }
        setConfig(blockchain, config.currentValidators, createVset(0n, 1n))
        await treasury.sendVsetChanged({ roundSince: round.until })
        setConfig(blockchain, config.currentValidators, createVset(1n, 2n))
        await treasury.sendVsetChanged({ roundSince: round.until })
        const state = await treasury.getTreasuryState()
        must(state.participations.get(round.until)).stakeHeldUntil = 0n
        await rewrite(state)
        const before = await treasury.getTreasuryState()
        const finish = external({
            to: treasury.address,
            body: beginCell()
                .storeUint(op.finishParticipation, 32)
                .storeUint(0, 64)
                .storeUint(round.until, 32)
                .endCell(),
        })
        const iter = await blockchain.sendMessageIter(finish)
        const pendings: bigint[] = []
        const repayments = new Map<bigint, Repayment>()
        for (let step = await iter.next(); step.done !== true; step = await iter.next()) {
            const tx = step.value
            expect(tx.description.type === 'generic' && tx.description.aborted).toBe(false)
            if (tx.inMessage?.info.dest?.toString() !== treasury.address.toString()) continue
            // a recovering round parks each answer and settles them all in settle_parked_loans
            if (!isOp(tx.inMessage.body, op.recoverStakeResult) && !isOp(tx.inMessage.body, op.settleParkedLoans)) {
                continue
            }
            const p = (await treasury.getTreasuryState()).participations.get(round.until)
            pendings.push(p?.pendingTake ?? 0n)
            for (const out of tx.outMessages.values()) {
                if (out.info.type !== 'external-out' || out.info.dest?.value !== 2n) continue // log::repayment
                const s = out.body.beginParse()
                s.loadUint(32)
                const r = {
                    incoming: s.loadCoins(),
                    loan: s.loadCoins(),
                    accrue: s.loadCoins(),
                    newCoins: s.loadCoins(),
                }
                s.loadCoins()
                s.loadCoins()
                s.loadCoins()
                repayments.set(idOf(s.loadAddress()), r)
            }
        }
        const after = await treasury.getTreasuryState()
        return { before, after, pendings, repayments }
    }

    const newCoinsOf = (round: Round, repayments: Map<bigint, Repayment>, name: string) =>
        must(repayments.get(idOf(must(round.borrowers.get(name)).address))).newCoins

    // A deposit of `coins`, checked against the price: coins * total_tokens / (total_coins + P_net)
    async function expectPricedAt(pendingTake: bigint, g: bigint) {
        expect(await treasury.getPendingTake()).toEqual({ pendingTake: net(pendingTake, g), deciding: false })
        const depositor = await blockchain.treasury('depositor', { balance: G(2000000) })
        const before = await treasury.getTreasuryState()
        const coins = G('1000000')
        const result = await treasury.sendDepositCoins(depositor.getSender(), {
            value: coins + fees.depositCoinsFee,
            coins,
        })
        expect(result.transactions).toHaveTransaction({ body: bodyOp(op.proxyTokensMinted), success: true })
        const after = await treasury.getTreasuryState()
        expect(after.totalCoins - before.totalCoins).toEqual(coins)
        expect(after.totalTokens - before.totalTokens).toEqual(
            (coins * before.totalTokens) / (before.totalCoins + net(pendingTake, g)),
        )
    }

    // ---------------------------------------------------------------------------------------------
    // Pricing a round
    // ---------------------------------------------------------------------------------------------

    // Criteria 1 and 8
    it('should price a deposit at k per loan, from the larger measured rate, whatever the old floor was', async () => {
        const run = async (rates: { lastMeasuredRate: bigint; previousMeasuredRate: bigint } | null) => {
            await deploy()
            if (rates != null) expect((await pricing({ rates })).transactions).not.toHaveTransaction({ success: false })
            const round = await openRound(G(500000))
            await bid(round, 'a', { loan: G(100000), collateral: G(1000) })
            await bid(round, 'b', { loan: G(200000), collateral: G(2000) })
            const { p, staked } = await decide(round)
            const rateP = pricingRate({ ...(rates ?? SEEDED), margin: 1311n })
            expect(p.rateP).toEqual(rateP)
            expect([p.weightW, p.gainG]).toEqual([0n, 0n])
            const a = stakedOf(round, staked, 'a')
            const b = stakedOf(round, staked, 'b')
            expect(a.accrueAmount).toBeGreaterThan(0n)
            expect(b.accrueAmount).toBeGreaterThan(0n)
            // k is above the floor on both, and the pending take is their sum
            expect(kOf(rateP, a)).toBeGreaterThan(a.minPayment)
            expect(kOf(rateP, b)).toBeGreaterThan(b.minPayment)
            expect(p.pendingTake).toEqual(kOf(rateP, a) + kOf(rateP, b))
            await expectPricedAt(must(p.pendingTake), GFEE)
            return rateP
        }
        // the higher measured rate plus 2%
        expect(await run({ lastMeasuredRate: 650000n, previousMeasuredRate: 700000n })).toEqual(
            ceilDiv(700000n * (65535n + 1311n), 65535n),
        )
        // the rates a deploy starts with (both GF, whose pool floor is RF), plus 2%
        expect(GF).toEqual(602477n) // ceil(585938 * 65535 / 63736)
        expect(await run(null)).toEqual(ceilDiv(GF * (65535n + 1311n), 65535n))
        // rates below the old floor price below it: the floor follows the rates, it does not lift them
        expect(await run({ lastMeasuredRate: 600000n, previousMeasuredRate: 1n })).toEqual(
            ceilDiv(600000n * (65535n + 1311n), 65535n),
        )
    })

    // Criterion 1: a loan bid at a higher share than the one in force at distribute keeps its own floor, which the
    // same rates give at that share
    it('should price a loan bid at a higher share at its own floor, from the rates', async () => {
        await deploy({ rewardShare: 8192n })
        expect((await pricing({ margin: 0n })).transactions).not.toHaveTransaction({ success: false })
        const round = await openRound(G(200000))
        await bid(round, 'a', { loan: G(100000), collateral: G(1000) })
        await treasury.sendSetRewardShare(governor.getSender(), { value: '1', newRewardShare: 0n })
        // no top-up: exactly the loan is available
        const { p, staked } = await decide(round, { available: () => G(100000) })
        const a = stakedOf(round, staked, 'a')
        expect([a.accrueAmount, a.borrowerRewardShare]).toEqual([0n, 8192n])
        // rho_p is the seeded rate itself (no margin), and the loan's own share leaves 7/8 of it: the floor
        expect(p.rateP).toEqual(grossed(RF, 8192n))
        const byRate = ceilDiv(ceilDiv(must(p.rateP) * (65535n - 8192n), 65535n) * a.loanAmount, billion)
        expect(byRate).toEqual(a.minPayment)
        expect(p.pendingTake).toEqual(a.minPayment)
        await expectPricedAt(a.minPayment, GFEE)
    })

    // Criterion 2
    it('should price and measure a loan lent alone in the no-top-up branch at its stored A = 0', async () => {
        await deploy({ governanceFee: 0n })
        await pricing({ rates: { lastMeasuredRate: 700000n, previousMeasuredRate: 700000n } })
        const round = await openRound(G(500000))
        // S = m + F + 101 GRAM, the edge of the request check with config 40 absent
        const edgeLoan = G(300000)
        // The floor at the seeded rates.
        const m = ceilDiv(ceilDiv(700000n * (65535n - SHARE), 65535n) * edgeLoan, billion)
        await bid(round, 'edge', { loan: edgeLoan, collateral: m + G(10) + G(101), maxStake: G(500000) })
        await bid(round, 'thick', { loan: G(100000), collateral: G(1000) })
        // config 40 rose by 49 GRAM since the bid: the edge loan is offered a top-up that does not fit, and is
        // lent alone
        setConfig(
            blockchain,
            40n,
            beginCell()
                .storeUint(1, 8)
                .storeCoins(G(150))
                .storeUint(0, 32)
                .storeUint(256, 16)
                .storeUint(256, 16)
                .storeUint(0, 16)
                .storeUint(0, 16)
                .storeUint(256, 16)
                .storeUint(256, 16)
                .storeUint(0, 16)
                .storeUint(0, 16)
                .storeUint(0, 16)
                .endCell(),
        )
        const { p, staked } = await decide(round, { available: () => G(490000) })
        const e = stakedOf(round, staked, 'edge')
        const t = stakedOf(round, staked, 'thick')
        expect(e.accrueAmount).toEqual(0n)
        expect(t.accrueAmount).toEqual(G(90000))
        const rateP = must(p.rateP)
        expect(p.pendingTake).toEqual(kOf(rateP, e) + kOf(rateP, t))
        // the offered share was 67,500 GRAM; priced with it the edge loan would add more
        expect(kOf(rateP, { ...e, accrueAmount: G(67500) })).toBeGreaterThan(kOf(rateP, e))

        // both loans earn their share: W counts the edge loan at L alone
        const s = await settle(round, [
            { name: 'edge', staked: e, delta: G(210) },
            { name: 'thick', staked: t, delta: G(133) },
        ])
        const gain = newCoinsOf(round, s.repayments, 'edge') + newCoinsOf(round, s.repayments, 'thick')
        expect(s.after.lastMeasuredRate).toEqual(measured(gain, wOf(e) + wOf(t), 0n, 700000n))
        expect(s.after.previousMeasuredRate).toEqual(700000n)
        expect(s.pendings[s.pendings.length - 1]).toEqual(0n)
    })

    // ---------------------------------------------------------------------------------------------
    // Measuring a settled round
    // ---------------------------------------------------------------------------------------------

    // Criterion 3
    it('should measure a settled round to the nanoGRAM with g > 0, leaving a punished loan out', async () => {
        await deploy()
        await pricing({ rates: { lastMeasuredRate: 690000n, previousMeasuredRate: 650000n } })
        const round = await openRound(G(600000))
        await bid(round, 'a', { loan: G(100000), collateral: G(1000) })
        await bid(round, 'b', { loan: G(150000), collateral: G(1500) })
        await bid(round, 'punished', { loan: G(100000), collateral: G(1000) })
        const { staked } = await decide(round)
        const a = stakedOf(round, staked, 'a')
        const b = stakedOf(round, staked, 'b')
        const x = stakedOf(round, staked, 'punished')
        const s = await settle(round, [
            { name: 'a', staked: a, delta: yieldOn(a, 720n) },
            { name: 'b', staked: b, delta: yieldOn(b, 720n) },
            { name: 'punished', staked: x, delta: -G(500) },
        ])
        // the punished loan paid its floor out of collateral, and is not counted
        expect(newCoinsOf(round, s.repayments, 'punished')).toBeGreaterThan(0n)
        const gain = newCoinsOf(round, s.repayments, 'a') + newCoinsOf(round, s.repayments, 'b')
        const expected = measured(gain, wOf(a) + wOf(b), GFEE, 690000n)
        expect(expected).toBeLessThan(capOf(690000n)) // not capped
        expect(expected).toBeGreaterThan(700000n)
        expect(s.after.lastMeasuredRate).toEqual(expected)
        expect(s.after.previousMeasuredRate).toEqual(690000n)
        expect(s.after.margin).toEqual(1311n)
        // counting the punished loan would have given another rate
        const withIt = measured(
            gain + newCoinsOf(round, s.repayments, 'punished'),
            wOf(a) + wOf(b) + wOf(x),
            GFEE,
            690000n,
        )
        expect(withIt).not.toEqual(expected)
        expect(s.pendings[s.pendings.length - 1]).toEqual(0n)
    })

    // Criterion 4
    it('should measure the same rate from rounds bid at b = 1803 and b = 8192, each priced at its own share', async () => {
        await deploy({ rewardShare: 1803n })
        const rates: bigint[] = []
        for (const share of [1803n, 8192n]) {
            await treasury.sendSetRewardShare(governor.getSender(), { value: '1', newRewardShare: share })
            await pricing({ rates: { lastMeasuredRate: 700000n, previousMeasuredRate: 700000n } })
            const round = await openRound(G(400000))
            await bid(round, 'a' + String(share), { loan: G(200000), collateral: G(2000) })
            const { p, staked } = await decide(round, { available: () => G(300000) })
            const a = stakedOf(round, staked, 'a' + String(share))
            expect([a.accrueAmount, a.borrowerRewardShare]).toEqual([G(100000), share])
            const rateP = pricingRate({
                lastMeasuredRate: 700000n,
                previousMeasuredRate: 700000n,
                margin: 1311n,
            })
            expect(p.rateP).toEqual(rateP)
            expect(p.pendingTake).toEqual(kOf(rateP, a))
            // the same reward per GRAM lent: 0.07%
            const s = await settle(round, [{ name: 'a' + String(share), staked: a, delta: G(210) }])
            const gain = newCoinsOf(round, s.repayments, 'a' + String(share))
            expect(s.after.lastMeasuredRate).toEqual(measured(gain, wOf(a), GFEE, 700000n))
            rates.push(must(s.after.lastMeasuredRate))
        }
        console.info('measured rates at b = 1803 and b = 8192: %s, %s', rates[0], rates[1])
        const diff = rates[0] > rates[1] ? rates[0] - rates[1] : rates[1] - rates[0]
        expect(diff).toBeLessThanOrEqual(2n)
    })

    // Criterion 5
    it('should measure the same rate with or without a rejected thin loan', async () => {
        const run = async (extra: 'none' | 'rejected') => {
            await deploy()
            await pricing({ rates: { lastMeasuredRate: 700000n, previousMeasuredRate: 700000n } })
            const round = await openRound(G(700000))
            // there is enough for every loan's whole room, so the measured loan takes A = L in every run
            await bid(round, 'measured', { loan: G(200000), collateral: G(40000) })
            if (extra === 'rejected') {
                // the least loan, the largest top-up it may take (A = L) and the most collateral T allows
                await bid(round, 'thin', { loan: G(100000), collateral: G(250000), unsigned: true })
            }
            const { staked } = await decide(round)
            const mm = stakedOf(round, staked, 'measured')
            expect(mm.accrueAmount).toEqual(G(200000))
            const loans = [{ name: 'measured', staked: mm, delta: yieldOn(mm, 287n) }]
            if (extra === 'rejected') {
                // the elector sent the unsigned stake straight back, and it has recovered already
                expect(staked.get(idOf(must(round.borrowers.get('thin')).address))).toBeUndefined()
            }
            const s = await settle(round, loans)
            expect(s.after.lastMeasuredRate).toEqual(
                measured(newCoinsOf(round, s.repayments, 'measured'), wOf(mm), GFEE, 700000n),
            )
            return must(s.after.lastMeasuredRate)
        }
        const alone = await run('none')
        expect(await run('rejected')).toEqual(alone)
    })

    // The elector's recorded stake of a loan, from its participates_in getter
    async function electorStake(r: Request): Promise<bigint> {
        const pub = BigInt('0x' + r.newStakeMsg.beginParse().loadBuffer(32).toString('hex'))
        const res = await blockchain.runGetMethod(electorAddress, 'participates_in', [{ type: 'int', value: pub }])
        return res.stackReader.readBigNumber()
    }

    // Measured loan, in the spec's Definitions
    it('should not count an accepted but unelected loan as measured, with the pool floor rate at 0', async () => {
        const run = async (withUnelected: boolean) => {
            await deploy({ poolFloorRate: 0n })
            await pricing({ rates: { lastMeasuredRate: 700000n, previousMeasuredRate: 700000n } })
            const round = await openRound(G(2000000))
            // enough for both loans' whole room, so the honest loan takes A = L in both runs
            await bid(round, 'honest', { loan: G(200000), collateral: G(2000) })
            if (withUnelected) await bid(round, 'unelected', { loan: G(200000), collateral: G(2000) })
            const { staked } = await decide(round)
            const h = stakedOf(round, staked, 'honest')
            const loans = [
                { name: 'honest', staked: h, delta: ((h.loanAmount + h.accrueAmount + h.stakeAmount) * 7n) / 10000n },
            ]
            if (withUnelected) {
                // the elector keeps 1 GRAM of the stake as confirmation, so it repays what it recorded
                const u = stakedOf(round, staked, 'unelected')
                const recorded = await electorStake(u)
                loans.push({
                    name: 'unelected',
                    staked: u,
                    delta: recorded - (u.loanAmount + u.accrueAmount + u.stakeAmount),
                })
            }
            const s = await settle(round, loans)
            if (withUnelected) expect(newCoinsOf(round, s.repayments, 'unelected')).toBeGreaterThan(0n)
            return must(s.after.lastMeasuredRate)
        }
        const alone = await run(false)
        expect(await run(true)).toEqual(alone)
    })

    // Criterion 6
    it('should cap a gift-inflated round with no history at a quarter above the grossed floor rate', async () => {
        await deploy()
        const round = await openRound(G(400000))
        await bid(round, 'a', { loan: G(200000), collateral: G(2000) })
        const a = stakedOf(round, (await decide(round)).staked, 'a')
        const s = await settle(round, [{ name: 'a', staked: a, delta: G(150) }], { name: 'a', amount: G(5000) })
        expect(newCoinsOf(round, s.repayments, 'a')).toBeGreaterThan(G(4000)) // the gift counted as reward
        expect(s.after.lastMeasuredRate).toEqual(ceilDiv(GF * 5n, 4n))
        expect(s.after.previousMeasuredRate).toEqual(SEEDED.lastMeasuredRate) // the seeded rate moved to previous
    })

    // Criterion 6
    it('should store the measured rate uncapped with no history and no floor', async () => {
        await deploy({ poolFloorRate: 0n })
        const round = await openRound(G(400000))
        await bid(round, 'a', { loan: G(200000), collateral: G(2000) })
        const a = stakedOf(round, (await decide(round)).staked, 'a')
        const s = await settle(round, [{ name: 'a', staked: a, delta: G(5000) }])
        const uncapped = ceilDiv(newCoinsOf(round, s.repayments, 'a') * billion * 65535n, wOf(a) * (65535n - GFEE))
        expect(uncapped).toBeGreaterThan(10_000_000n)
        expect(s.after.lastMeasuredRate).toEqual(uncapped)
    })

    // Criterion 19
    it.each([
        ['no base', null],
        ['a base at the limit', { lastMeasuredRate: RATE_MAX, previousMeasuredRate: RATE_MAX }],
    ])('should cap the measured rate at the uint24 limit from %s without a throw', async (_, rates) => {
        await deploy({ poolFloorRate: 0n })
        if (rates != null) await pricing({ rates })
        const round = await openRound(G(400000))
        // the floor at a base of the limit is about 3255 GRAM on this loan
        await bid(round, 'a', { loan: G(200000), collateral: G(rates == null ? 2000 : 4000) })
        const a = stakedOf(round, (await decide(round)).staked, 'a')
        const s = await settle(round, [{ name: 'a', staked: a, delta: G(20000) }])
        expect(s.after.lastMeasuredRate).toEqual(RATE_MAX)
        expect(s.after.previousMeasuredRate).toEqual(rates == null ? 0n : RATE_MAX)
    })

    // Criteria 7 and 19
    it('should leave both rates unchanged after a round that lent nothing', async () => {
        await deploy()
        await pricing({ rates: { lastMeasuredRate: 700000n, previousMeasuredRate: 650000n } })
        const round = await openRound(G(400000))
        await bid(round, 'a', { loan: G(200000), collateral: G(2000) })
        // nothing available: the bid is refunded and the round settles in process_loan_requests, and is gone
        const { found } = await decide(round, { available: () => 0n })
        expect(found).toBe(false)
        expect(await settings()).toEqual({ lastMeasuredRate: 700000n, previousMeasuredRate: 650000n, margin: 1311n })
    })

    // Criterion 9, settling in recover_stake_result
    it('should leave both rates unchanged after a round the elector rejected', async () => {
        await deploy()
        await pricing({ rates: { lastMeasuredRate: 700000n, previousMeasuredRate: 650000n } })
        const round = await openRound(G(400000))
        await bid(round, 'a', { loan: G(100000), collateral: G(1000), unsigned: true })
        await bid(round, 'b', { loan: G(100000), collateral: G(1000), unsigned: true })
        const { found } = await decide(round)
        // both stakes came straight back, and the round settled and is gone
        expect(found).toBe(false)
        expect(await settings()).toEqual({ lastMeasuredRate: 700000n, previousMeasuredRate: 650000n, margin: 1311n })
    })

    // Criterion 9, settling in process_loan_requests: a round whose last refund is in its last continuation
    it('should settle a round in process_loan_requests, measuring only when it has measured loans', async () => {
        const run = async (weightW: bigint, gainG: bigint) => {
            await deploy()
            await pricing({ rates: { lastMeasuredRate: 700000n, previousMeasuredRate: 650000n } })
            const roundSince = 2_000_000_000n
            const request: Request = {
                minPayment: G(60),
                borrowerRewardShare: SHARE,
                loanAmount: G(100000),
                accrueAmount: 0n,
                stakeAmount: G(1000),
                requestFee: 0n,
                maxStake: 0n,
                seatFee: G(10),
                newStakeMsg: emptyNewStakeMsg,
            }
            const rejected = Dictionary.empty(Dictionary.Keys.BigUint(256), requestDictionaryValue).set(12345n, request)
            const state = await treasury.getTreasuryState()
            state.participations.set(roundSince, {
                state: ParticipationState.Distributing,
                size: 1n,
                rejected: beginCell().storeDictDirect(rejected).endCell(),
                rateP: 700000n,
                weightW,
                gainG,
            })
            state.totalBorrowersStake += G(1000)
            state.totalRequestFees += fees.requestLoanFee
            await rewrite(state, undefined, G(1000) + fees.requestLoanFee)
            const result = await blockchain.sendMessage(
                internal({
                    from: treasury.address,
                    to: treasury.address,
                    value: G(1),
                    body: beginCell()
                        .storeUint(op.processLoanRequests, 32)
                        .storeUint(0, 64)
                        .storeUint(roundSince, 32)
                        .endCell(),
                }),
            )
            expect(result.transactions).toHaveTransaction({
                to: treasury.address,
                body: bodyOp(op.processLoanRequests),
                success: true,
            })
            expect(result.transactions).toHaveTransaction({ from: treasury.address, body: bodyOp(op.requestRejected) })
            return settings()
        }
        // the elector rejected every loan: W = 0, nothing measured
        expect(await run(0n, 0n)).toEqual({ lastMeasuredRate: 700000n, previousMeasuredRate: 650000n, margin: 1311n })
        // loans that recovered with their share before the last continuation: measured here
        expect(await run(G(97000), G(70))).toEqual({
            lastMeasuredRate: measured(G(70), G(97000), GFEE, 700000n),
            previousMeasuredRate: 700000n,
            margin: 1311n,
        })
    })

    // ---------------------------------------------------------------------------------------------
    // One rate per round, and the pending take back to 0
    // ---------------------------------------------------------------------------------------------

    // Criteria 10 and 11
    it('should keep one pricing rate for a multi-message decide across a margin change and a settlement', async () => {
        await deploy()
        await rewrite(null, await compileTreasuryWithDecideBatch(1))
        const round = await openRound(G(700000))
        await bid(round, 'a', { loan: G(100000), collateral: G(1000) })
        await bid(round, 'b', { loan: G(150000), collateral: G(1500) })
        await bid(round, 'c', { loan: G(200000), collateral: G(2000) })
        const rateP = pricingRate({ ...SEEDED, margin: 1311n })
        const { p, decides, staked } = await decide(round, {
            between: async () => {
                // a margin change and a settlement elsewhere land between two decide messages
                const state = await treasury.getTreasuryState()
                expect(state.participations.get(round.until)?.rateP).toEqual(rateP)
                await rewrite({ ...state, margin: 6554n, lastMeasuredRate: 900000n, previousMeasuredRate: 800000n })
            },
        })
        expect(decides).toBeGreaterThan(3)
        expect(await settings()).toEqual({ lastMeasuredRate: 900000n, previousMeasuredRate: 800000n, margin: 6554n })
        expect(p.rateP).toEqual(rateP)
        const loans = ['a', 'b', 'c'].map((name) => ({ name, staked: stakedOf(round, staked, name) }))
        for (const l of loans) expect(l.staked.accrueAmount).toBeGreaterThan(0n)
        expect(p.pendingTake).toEqual(loans.reduce((sum, l) => sum + kOf(rateP, l.staked), 0n))
        const s = await settle(
            round,
            loans.map((l) => ({ ...l, delta: ((l.staked.loanAmount + l.staked.accrueAmount) * 7n) / 10000n })),
        )
        // the parked answers leave the pending take as it is, and the batch takes off every k at once
        expect(s.pendings).toEqual([must(p.pendingTake), must(p.pendingTake), must(p.pendingTake), 0n])
        // and the settlement measured against the rates in force then
        expect(s.after.previousMeasuredRate).toEqual(900000n)
    })

    // Criterion 11
    it("should bring every round's pending take back to 0, with and without a top-up", async () => {
        for (const topUp of [true, false]) {
            await deploy()
            await pricing({ rates: { lastMeasuredRate: 690000n, previousMeasuredRate: 0n } })
            const round = await openRound(G(600000))
            // a's large collateral puts its pool floor per staked GRAM below b's
            await bid(round, 'a', { loan: G(100000), collateral: G(20000) })
            await bid(round, 'b', { loan: G(200000), collateral: G(2000) })
            const { p, staked } = await decide(round, topUp ? {} : { available: () => G(300000) })
            const a = stakedOf(round, staked, 'a')
            const b = stakedOf(round, staked, 'b')
            expect(a.accrueAmount > 0n).toBe(topUp)
            expect(p.pendingTake).toEqual(kOf(must(p.rateP), a) + kOf(must(p.rateP), b))
            const s = await settle(round, [
                { name: 'a', staked: a, delta: yieldOn(a, 287n) },
                // the same yield per staked GRAM: b pays only its floor
                { name: 'b', staked: b, delta: yieldOn(b, 287n) },
            ])
            // the parked answers leave the pending take as it is, and the batch takes off both k at once
            expect(s.pendings).toEqual([must(p.pendingTake), must(p.pendingTake), 0n])
            expect(await treasury.getPendingTake()).toEqual({ pendingTake: 0n, deciding: false })
        }
    })

    // Criterion 16
    it('should clamp rho_p at the uint24 limit with the largest rates and margin, and price and settle from it', async () => {
        await deploy()
        await pricing({ margin: 6554n, rates: { lastMeasuredRate: RATE_MAX, previousMeasuredRate: RATE_MAX } })
        const round = await openRound(G(500000))
        // the floors at the largest rate are about 1627 and 3255 GRAM on these loans
        await bid(round, 'a', { loan: G(100000), collateral: G(2000) })
        await bid(round, 'b', { loan: G(200000), collateral: G(4000) })
        const { p, staked } = await decide(round)
        expect(p.rateP).toEqual(RATE_MAX)
        const a = stakedOf(round, staked, 'a')
        const b = stakedOf(round, staked, 'b')
        expect(p.pendingTake).toEqual(kOf(RATE_MAX, a) + kOf(RATE_MAX, b))
        await expectPricedAt(must(p.pendingTake), GFEE)
        const s = await settle(round, [
            { name: 'a', staked: a, delta: G(100) },
            { name: 'b', staked: b, delta: G(200) },
        ])
        expect(s.pendings[s.pendings.length - 1]).toEqual(0n)
    })

    // ---------------------------------------------------------------------------------------------
    // Records from before the upgrade
    // ---------------------------------------------------------------------------------------------

    // Criterion 12
    it('should read a live-layout record and config as 0, settle it at k = m and measure only the loans after the upgrade', async () => {
        const run = async (share: (r: Request) => bigint) => {
            await deploy()
            const round = await openRound(G(500000))
            await bid(round, 'a', { loan: G(100000), collateral: G(1000) })
            await bid(round, 'b', { loan: G(200000), collateral: G(2000) })
            const { staked } = await decide(round)
            const a = stakedOf(round, staked, 'a')
            const b = stakedOf(round, staked, 'b')
            // the record and the config as the live code stores them: no tail, no blocks, and a pending take
            // that is the sum of the floors
            const state = await treasury.getTreasuryState()
            const p = must(state.participations.get(round.until))
            delete p.rateP
            delete p.weightW
            delete p.gainG
            p.pendingTake = a.minPayment + b.minPayment
            await rewrite({ ...state, lastMeasuredRate: -1n, previousMeasuredRate: -1n, margin: -1n, assumedFine: -1n })
            const read = await treasury.getTreasuryState()
            expect(read.participations.get(round.until)?.rateP).toBeUndefined()
            expect([read.lastMeasuredRate, read.previousMeasuredRate, read.margin, read.assumedFine]).toEqual([
                0n,
                0n,
                1311n,
                0n,
            ])
            const s = await settle(round, [
                { name: 'a', staked: a, delta: share(a) },
                { name: 'b', staked: b, delta: share(b) },
            ])
            // k = m on each loan, so the batch brings the pending take exactly to 0; the parked answers leave it
            const floors = a.minPayment + b.minPayment
            expect(s.pendings).toEqual([floors, floors, 0n])
            return { s, a, b, round }
        }
        // the loans earn a reward equal to their floors: elected and fully charged, so the floor is waived and
        // they are measured, from those recoveries alone and with no base to cap from
        const floors = await run((r) => r.minPayment)
        const floorsGain =
            newCoinsOf(floors.round, floors.s.repayments, 'a') + newCoinsOf(floors.round, floors.s.repayments, 'b')
        expect(await settings()).toEqual({
            lastMeasuredRate: measured(floorsGain, wOf(floors.a) + wOf(floors.b), GFEE, 0n),
            previousMeasuredRate: 0n,
            margin: 1311n,
        })
        expect(floors.s.after.participations.size).toEqual(0)
        // the loans earn their share, measured from those recoveries alone
        const shares = await run((r) => ((r.loanAmount + r.accrueAmount) * 65n) / 100000n)
        const gain =
            newCoinsOf(shares.round, shares.s.repayments, 'a') + newCoinsOf(shares.round, shares.s.repayments, 'b')
        expect(await settings()).toEqual({
            lastMeasuredRate: measured(gain, wOf(shares.a) + wOf(shares.b), GFEE, 0n),
            previousMeasuredRate: 0n,
            margin: 1311n,
        })
    })

    // ---------------------------------------------------------------------------------------------
    // The setter
    // ---------------------------------------------------------------------------------------------

    function setterOk(result: SendMessageResult, from: Address) {
        expect(result.transactions).toHaveTransaction({
            from,
            to: treasury.address,
            body: bodyOp(op.setDepositPricing),
            success: true,
        })
        expect(result.transactions).toHaveTransaction({ from: treasury.address, to: from, body: bodyOp(op.gasExcess) })
    }

    async function dataHash() {
        const c = await blockchain.getContract(treasury.address)
        return c.accountState?.type === 'active' ? c.accountState.state.data?.hash().toString('hex') : 'none'
    }

    // Criterion 14
    it('should refuse set_deposit_pricing from anyone but the governor and above a 10% margin, changing nothing', async () => {
        await deploy()
        const stranger = await blockchain.treasury('stranger')
        setterOk(
            await pricing({ margin: 3000n, rates: { lastMeasuredRate: 1000n, previousMeasuredRate: 2000n } }),
            governor.address,
        )
        const before = await dataHash()
        for (const [from, opts, exitCode] of [
            [halter, { margin: 100n }, 103],
            [stranger, { rates: { lastMeasuredRate: 5n, previousMeasuredRate: 5n } }, 103],
            [stranger, { margin: 6555n }, 103],
            [governor, { margin: 6555n }, 109],
            [governor, { margin: 65535n, rates: { lastMeasuredRate: 5n, previousMeasuredRate: 5n } }, 109],
        ] as const) {
            const result = await pricing(opts, from)
            expect(result.transactions).toHaveTransaction({
                from: from.address,
                to: treasury.address,
                body: bodyOp(op.setDepositPricing),
                success: false,
                exitCode,
            })
            expect(await dataHash()).toEqual(before)
        }
        expect(await settings()).toEqual({ lastMeasuredRate: 1000n, previousMeasuredRate: 2000n, margin: 3000n })
    })

    // Criteria 14 and 15
    it('should store exactly what set_deposit_pricing sends at its limits, and keep a part left out', async () => {
        await deploy()
        const before = await treasury.getTreasuryState()
        setterOk(await pricing({ margin: 0n }), governor.address)
        expect(await settings()).toEqual({ ...SEEDED, margin: 0n })
        setterOk(await pricing({ margin: 6554n }), governor.address)
        expect(await settings()).toEqual({ ...SEEDED, margin: 6554n })
        setterOk(await pricing({ rates: { lastMeasuredRate: RATE_MAX, previousMeasuredRate: 0n } }), governor.address)
        expect(await settings()).toEqual({ lastMeasuredRate: RATE_MAX, previousMeasuredRate: 0n, margin: 6554n })
        setterOk(await pricing({ rates: { lastMeasuredRate: 0n, previousMeasuredRate: RATE_MAX } }), governor.address)
        expect(await settings()).toEqual({ lastMeasuredRate: 0n, previousMeasuredRate: RATE_MAX, margin: 6554n })
        setterOk(
            await pricing({ margin: 1n, rates: { lastMeasuredRate: 123n, previousMeasuredRate: 456n } }),
            governor.address,
        )
        expect(await settings()).toEqual({ lastMeasuredRate: 123n, previousMeasuredRate: 456n, margin: 1n })
        // neither part: nothing changes
        setterOk(await pricing({}), governor.address)
        expect(await settings()).toEqual({ lastMeasuredRate: 123n, previousMeasuredRate: 456n, margin: 1n })
        // the other loan settings are as they were
        const after = await treasury.getTreasuryState()
        const rest = (s: typeof before) => [
            s.governanceFee,
            s.borrowerFee,
            s.rewardShare,
            s.minRequestStake,
            s.minSeatRate,
            s.assumedFine,
        ]
        expect(rest(after)).toEqual(rest(before))
    })

    // Criterion 15
    it('should leave a settlement in place on a margin-only change, and the margin on a rates-only one', async () => {
        await deploy()
        await pricing({ rates: { lastMeasuredRate: 700000n, previousMeasuredRate: 650000n } })
        const round = await openRound(G(400000))
        await bid(round, 'a', { loan: G(200000), collateral: G(2000) })
        const a = stakedOf(round, (await decide(round)).staked, 'a')
        const s = await settle(round, [{ name: 'a', staked: a, delta: G(280) }])
        const settled = { lastMeasuredRate: must(s.after.lastMeasuredRate), previousMeasuredRate: 700000n }
        expect(settled.lastMeasuredRate).not.toEqual(700000n)
        // the multisig's margin order lands after the settlement
        setterOk(await pricing({ margin: 2000n }), governor.address)
        expect(await settings()).toEqual({ ...settled, margin: 2000n })
        setterOk(await pricing({ rates: { lastMeasuredRate: 1n, previousMeasuredRate: 2n } }), governor.address)
        expect(await settings()).toEqual({ lastMeasuredRate: 1n, previousMeasuredRate: 2n, margin: 2000n })
    })

    // Criterion 13
    it('should keep the rates and the margin through every other governor setter', async () => {
        await deploy()
        await pricing({ margin: 2000n, rates: { lastMeasuredRate: 700001n, previousMeasuredRate: 650002n } })
        const expected = { lastMeasuredRate: 700001n, previousMeasuredRate: 650002n, margin: 2000n }
        const calls: [string, () => Promise<SendMessageResult>][] = [
            [
                'reward share',
                () => treasury.sendSetRewardShare(governor.getSender(), { value: '1', newRewardShare: 1000n }),
            ],
            [
                // the same limits as stored: this test runs in the fee-change window, where a change of either
                // limit is refused, and the message still rebuilds the loan config
                'loan limits',
                () =>
                    treasury.sendSetLoanLimits(governor.getSender(), {
                        value: '1',
                        minLoan: 100000n,
                        maxStakeLimit: 0n,
                    }),
            ],
            [
                'borrower fee',
                () => treasury.sendSetBorrowerFee(governor.getSender(), { value: '1', newBorrowerFee: 5n }),
            ],
            [
                'seat rate',
                () =>
                    treasury.sendSetSeatRate(governor.getSender(), {
                        value: '1',
                        minSeatRate: 0n,
                        recipient: recipient.address,
                    }),
            ],
            [
                'governance fee',
                () => treasury.sendSetGovernanceFee(governor.getSender(), { value: '1', newGovernanceFee: 100n }),
            ],
            [
                'rounds imbalance',
                () => treasury.sendSetRoundsImbalance(governor.getSender(), { value: '1', newRoundsImbalance: 128n }),
            ],
            ['assumed fine', () => treasury.sendSetAssumedFine(governor.getSender(), { value: '1', finePart: 4242n })],
        ]
        for (const [name, call] of calls) {
            const result = await call()
            expect(result.transactions).not.toHaveTransaction({ to: treasury.address, success: false })
            expect([name, await settings()]).toEqual([name, expected])
        }
        const state = await treasury.getTreasuryState()
        expect([
            state.rewardShare,
            state.minRequestStake,
            state.borrowerFee,
            state.governanceFee,
            state.assumedFine,
        ]).toEqual([1000n, 100000n, 5n, 100n, 4242n])
    })

    // Criterion 18
    it('should use a hand-set rate for the next round to open only, shift it into previous_measured_rate and cap from it', async () => {
        await deploy()
        const round = await openRound(G(400000))
        await bid(round, 'a', { loan: G(200000), collateral: G(2000) })
        const { p, staked } = await decide(round)
        const a = stakedOf(round, staked, 'a')
        const opened = pricingRate({ ...SEEDED, margin: 1311n })
        expect(p.rateP).toEqual(opened)
        // set by hand while the round is open: its rho_p and its pending take stay
        const H = 800000n
        await pricing({ rates: { lastMeasuredRate: H, previousMeasuredRate: 0n } })
        const still = await participation(round)
        expect([still.rateP, still.pendingTake]).toEqual([opened, kOf(opened, a)])
        // a gift-sized round: capped a quarter above the hand-set rate, which moves to previous_measured_rate
        const s = await settle(round, [{ name: 'a', staked: a, delta: G(150) }], { name: 'a', amount: G(5000) })
        expect(s.pendings[s.pendings.length - 1]).toEqual(0n)
        expect(await settings()).toEqual({
            lastMeasuredRate: ceilDiv(H * 5n, 4n),
            previousMeasuredRate: H,
            margin: 1311n,
        })

        // a rate set by hand now prices the next round to open
        await pricing({ rates: { lastMeasuredRate: 750000n, previousMeasuredRate: 760000n } })
        const next = await openRound(G(0))
        await bid(next, 'b', { loan: G(200000), collateral: G(2000) })
        const n = await decide(next)
        expect(n.p.rateP).toEqual(ceilDiv(760000n * (65535n + 1311n), 65535n))
    })
})
