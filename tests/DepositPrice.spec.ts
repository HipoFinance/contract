import { compile } from '@ton/blueprint'
import { Blockchain, BlockchainTransaction, SandboxContract, TreasuryContract, createShardAccount } from '@ton/sandbox'
import { Address, Cell, Dictionary, beginCell, external, toNano } from '@ton/core'
import { readFileSync } from 'fs'
import {
    accumulateFees,
    bodyOp,
    createNewStakeMsg,
    createVset,
    emptyNewStakeMsg,
    getElector,
    setConfig,
    updateFeeConfig,
} from './helper'
import { config, err, op } from '../wrappers/common'
import {
    Participation,
    ParticipationState,
    Request,
    Treasury,
    TreasuryConfig,
    TreasuryFees,
    emptyDictionaryValue,
    participationDictionaryValue,
    requestDictionaryValue,
    treasuryConfigToCell,
} from '../wrappers/Treasury'
import { createElectionConfig, electorConfigToCell } from '../wrappers/elector-test/Elector'
import { Parent } from '../wrappers/Parent'
import { Wallet } from '../wrappers/Wallet'
import { buildBlockchainLibraries, exportLibCode } from '../wrappers/Librarian'

// A deposit mints at the rate the pool will have once the rounds already lent out have booked their
// agreed take: tokens = coins * total_tokens / (total_coins + P_net), where P is the sum of min_payment
// over the loans of every round that still owes its reward, and P_net is P less the governance fee that
// recover_stake_result will take from it. Deposits are refused while a round is distributing.
//
// The baseline runs the same sequences on the code before this change, the soft-close release captured
// from mainnet on 2026-11-27 (tests/fixtures/treasury-live-code.boc, 5f22ab65...), with instant_mint on as
// it is on mainnet.

const GOVERNANCE_FEE = 4096n // what the other specs run with
const TEN_PERCENT = 6554n // 6554 / 65535 = 10.0008%

describe('Deposit Price', () => {
    let electorCode: Cell
    let treasuryCode: Cell
    let previousCode: Cell
    let parentCode: Cell
    let walletCode: Cell
    let collectionCode: Cell
    let billCode: Cell
    let loanCode: Cell
    let blockchainLibs: Cell

    beforeAll(async () => {
        electorCode = await compile('elector-test/Elector')
        treasuryCode = await compile('Treasury')
        previousCode = Cell.fromBoc(readFileSync(__dirname + '/fixtures/treasury-live-code.boc'))[0]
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
        expect(previousCode.hash().toString('hex').startsWith('5f22ab65')).toBe(true)
    })

    let blockchain: Blockchain
    let halter: SandboxContract<TreasuryContract>
    let governor: SandboxContract<TreasuryContract>
    let treasury: SandboxContract<Treasury>
    let parent: SandboxContract<Parent>
    let fees: TreasuryFees
    let electorAddress: Address
    let code: Cell

    // The storage of the code before this change: the same root with the instant_mint bit after stopped.
    // A fresh treasury has no participations, so nothing else differs.
    function previousLayout(data: Cell): Cell {
        const s = data.beginParse()
        const b = beginCell()
        for (let i = 0; i < 7; i++) b.storeCoins(s.loadCoins())
        b.storeAddress(s.loadMaybeAddress())
        b.storeMaybeRef(s.loadMaybeRef())
        b.storeBit(s.loadBit()) // stopped
        b.storeBit(true) // instant_mint
        b.storeRef(s.loadRef())
        b.storeRef(s.loadRef())
        s.endParse()
        return b.endCell()
    }

    async function deploy(opts: { previous?: boolean; governanceFee?: bigint } = {}) {
        blockchain = await Blockchain.create()
        blockchain.libs = blockchainLibs
        blockchain.now = Math.floor(Date.now() / 1000)
        updateFeeConfig(blockchain)
        halter = await account('halter')
        governor = await account('governor')
        code = opts.previous === true ? previousCode : treasuryCode
        const treasuryConfig: TreasuryConfig = {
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
            loanCodes: Dictionary.empty(Dictionary.Keys.BigUint(32), Dictionary.Values.Cell()).set(0n, loanCode),
            previousRate: 1_000_000_000n,
            currentRate: 1_000_000_000n,
            windowDuration: 0n,
            lastSettledRound: 0n,
            halter: halter.address,
            governor: governor.address,
            proposedGovernor: null,
            governanceFee: opts.governanceFee ?? GOVERNANCE_FEE,
            borrowerFee: 0n,
            rewardShare: 1799n,
            collectionCodes: Dictionary.empty(Dictionary.Keys.BigUint(32), Dictionary.Values.Cell()).set(
                0n,
                collectionCode,
            ),
            billCodes: Dictionary.empty(Dictionary.Keys.BigUint(32), Dictionary.Values.Cell()).set(0n, billCode),
            oldParents: Dictionary.empty(Dictionary.Keys.BigUint(256), emptyDictionaryValue),
            midRate: 1_000_000_000n,
            midRound: 0n,
            // Since the seat fee auction the pool's minimum is the pool floor, a rate for every bid: here
            // ceil(1333334 * 300000 / 10^9) = 400.0002 GRAM on each 300000 loan, the minimum the bids below
            // used to state. The code before has no such rate, and is given none.
            poolFloorRate: opts.previous === true ? undefined : POOL_FLOOR_RATE,
        }
        const fresh = Treasury.createFromConfig(treasuryConfig, code)
        const init = fresh.init
        if (init == null) throw new Error('no init')
        const data = opts.previous === true ? previousLayout(init.data) : init.data
        // same address either way, so both runs see the same loan and collection addresses
        await blockchain.setShardAccount(
            fresh.address,
            createShardAccount({ workchain: 0, address: fresh.address, code, data, balance: toNano('1') }),
        )
        treasury = blockchain.openContract(Treasury.createFromAddress(fresh.address))
        parent = blockchain.openContract(
            Parent.createFromConfig(
                { totalTokens: 0n, treasury: treasury.address, walletCode, content: Cell.EMPTY },
                parentCode,
            ),
        )
        const deployer = await account('deployer')
        await parent.sendDeploy(deployer.getSender(), { value: '1' })
        await treasury.sendSetParent(governor.getSender(), { value: '1', newParent: parent.address })
        fees = await treasury.getTreasuryFees(0n)
        await treasury.sendWithdrawSurplus(governor.getSender(), { value: '10', destination: governor.address })
        electorAddress = getElector(blockchain)
    }

    const idOf = (a: Address) => BigInt('0x' + a.hash.toString('hex'))
    // every account can afford the 1M deposits here; the sandbox's default is 1M
    const account = (name: string) => blockchain.treasury(name, { balance: toNano('100000000') })
    const now = () => BigInt(blockchain.now ?? 0)
    const net = (p: bigint, g: bigint) => p - (p * g) / 65535n
    function must<T>(value: T | undefined | null): T {
        if (value == null) throw new Error('expected a value')
        return value
    }

    // ---------------------------------------------------------------------------------------------
    // Rounds
    // ---------------------------------------------------------------------------------------------

    // The pool floor rate of the new code, 400.0002 GRAM on 300000
    const POOL_FLOOR_RATE = 1333334n

    // `minPayment` is what the bid states to the code before this change; the new code takes the pool
    // floor from POOL_FLOOR_RATE instead, and ranks by `seatFee`, set in the same order. The collateral
    // covers the pool floor and the seat fee scaled to the top-up (formula 6 of
    // docs/specs/2026-12-09-seat-fee-auction.md), so that a lone loan still takes the whole pool.
    interface Bid {
        name: string
        loan: string
        minPayment: string
        seatFee: string
        collateral: string
        // an unsigned new-stake message, which the elector returns at once
        unsigned?: boolean
    }

    interface Round {
        until: bigint
        electedFor: bigint
        participateSince: bigint
        currentRoundSince: bigint
        loans: Map<string, Address>
        borrowers: Map<string, SandboxContract<TreasuryContract>>
        staked: Map<string, Request>
    }

    // Starts a validation period now, so the next round can be bid on, and points the elector at it.
    async function openRound(): Promise<Round> {
        const times = await treasury.getTimes()
        const electedFor = times.nextRoundSince - times.currentRoundSince
        const since = now()
        const until = since + electedFor
        setConfig(blockchain, config.currentValidators, createVset(since, until))
        await setElector(until)
        const opened = await treasury.getTimes()
        return {
            until,
            electedFor,
            participateSince: opened.participateSince,
            currentRoundSince: opened.currentRoundSince,
            loans: new Map(),
            borrowers: new Map(),
            staked: new Map(),
        }
    }

    async function setElector(electAt: bigint, credits?: Dictionary<bigint, bigint>, balance?: bigint) {
        await blockchain.setShardAccount(
            electorAddress,
            createShardAccount({
                workchain: -1,
                address: electorAddress,
                code: electorCode,
                data: electorConfigToCell({ currentElection: createElectionConfig({ electAt }), credits }),
                balance: balance ?? toNano('1'),
            }),
        )
    }

    async function bid(round: Round, bids: Bid[]) {
        for (const b of bids) {
            const borrower = await account(b.name)
            const loan = await treasury.getLoanAddress(borrower.address, round.until)
            round.borrowers.set(b.name, borrower)
            round.loans.set(b.name, loan)
            const newStakeMsg = b.unsigned === true ? emptyNewStakeMsg : await createNewStakeMsg(loan, round.until)
            const value = toNano(b.collateral) + fees.requestLoanFee
            if (code === previousCode) {
                const result = await treasury.sendRequestLoan(borrower.getSender(), {
                    value,
                    roundSince: round.until,
                    loanAmount: b.loan,
                    minPayment: b.minPayment,
                    maxStake: '0',
                    newStakeMsg,
                })
                expect(result.transactions).toHaveTransaction({ body: bodyOp(op.requestLoan), success: true })
                continue
            }
            const result = await treasury.sendRequestLoanV2(borrower.getSender(), {
                value,
                roundSince: round.until,
                loanAmount: b.loan,
                seatFee: b.seatFee,
                maxStake: '0',
                newStakeMsg,
            })
            expect(result.transactions).toHaveTransaction({ body: bodyOp(op.requestLoanV2), success: true })
        }
    }

    // Moves the validator set so the round's participate_since is now, ready for participate_in_election.
    function electionTime(round: Round) {
        const since = now() - round.participateSince + round.currentRoundSince
        setConfig(blockchain, config.currentValidators, createVset(since, since + round.electedFor))
        setConfig(blockchain, config.nextValidators, null)
    }

    function participateMessage(round: Round) {
        const body = beginCell().storeUint(op.participateInElection, 32).storeUint(0, 64).storeUint(round.until, 32)
        return external({ to: treasury.address, body: body.endCell() })
    }

    async function readStaked(round: Round) {
        const participation = await treasury.getParticipation(round.until)
        round.staked.clear()
        for (const [name, borrower] of round.borrowers) {
            const request = participation.staked?.get(idOf(borrower.address))
            if (request != null) round.staked.set(name, request)
        }
    }

    async function stake(round: Round, bids: Bid[]) {
        await bid(round, bids)
        electionTime(round)
        const result = await blockchain.sendMessage(participateMessage(round))
        expect(result.transactions).not.toHaveTransaction({ to: treasury.address, success: false })
        await readStaked(round)
        return result
    }

    // The two validator-set changes that take a staked round to held, and the clock past its hold.
    async function hold(round: Round) {
        setConfig(blockchain, config.currentValidators, createVset(0n, 1n))
        await treasury.sendVsetChanged({ roundSince: round.until })
        setConfig(blockchain, config.currentValidators, createVset(1n, 2n))
        await treasury.sendVsetChanged({ roundSince: round.until })
        const held = await treasury.getParticipation(round.until)
        expect(held.state).toEqual(ParticipationState.Held)
        blockchain.now = Number(must(held.stakeHeldUntil))
    }

    // Has the elector pay each staked loan back its stake plus `reward(request)`.
    async function credit(round: Round, reward: (r: Request) => bigint) {
        const credits = Dictionary.empty(Dictionary.Keys.BigUint(256), Dictionary.Values.BigVarUint(4))
        let total = 0n
        for (const [name, loan] of round.loans) {
            const s = round.staked.get(name)
            if (s == null) continue
            const c = s.loanAmount + s.accrueAmount + s.stakeAmount + reward(s)
            credits.set(idOf(loan), c)
            total += c
        }
        await setElector(0n, credits, total + toNano('1'))
    }

    const finishMessage = (round: Round) =>
        external({
            to: treasury.address,
            body: beginCell()
                .storeUint(op.finishParticipation, 32)
                .storeUint(0, 64)
                .storeUint(round.until, 32)
                .endCell(),
        })

    async function finish(round: Round) {
        const result = await blockchain.sendMessage(finishMessage(round))
        expect(result.transactions).toHaveTransaction({ body: bodyOp(op.recoverStakeResult), success: true })
        return result
    }

    // ---------------------------------------------------------------------------------------------
    // Deposits and reads
    // ---------------------------------------------------------------------------------------------

    async function deposit(who: SandboxContract<TreasuryContract>, coins: bigint) {
        const before = await treasury.getTreasuryState()
        // the coins are named, so the same deposit credits the same coins whatever the fee of the code
        const result = await treasury.sendDepositCoins(who.getSender(), { value: coins + fees.depositCoinsFee, coins })
        const after = await treasury.getTreasuryState()
        expect(result.transactions).toHaveTransaction({ body: bodyOp(op.proxyTokensMinted), success: true })
        accumulateFees(result.transactions)
        return {
            result,
            before,
            after,
            coins: after.totalCoins - before.totalCoins,
            tokens: after.totalTokens - before.totalTokens,
        }
    }

    function expectRefused(transactions: BlockchainTransaction[], from: Address) {
        expect(transactions).toHaveTransaction({
            from,
            to: treasury.address,
            body: bodyOp(op.depositCoins),
            success: false,
            exitCode: err.decidingLoans,
        })
        expect(transactions).toHaveTransaction({ from: treasury.address, to: from, inMessageBounced: true })
        expect(transactions).not.toHaveTransaction({ from: treasury.address, body: bodyOp(op.proxyTokensMinted) })
    }

    async function unstakeAll(who: SandboxContract<TreasuryContract>) {
        const wallet = blockchain.openContract(Wallet.createFromAddress(await parent.getWalletAddress(who.address)))
        const [tokens] = await wallet.getWalletState()
        const walletFees = await wallet.getWalletFees()
        const before = await treasury.getTreasuryState()
        const result = await wallet.sendUnstakeTokens(who.getSender(), {
            value: walletFees.unstakeTokensFee,
            tokens,
        })
        expect(result.transactions).toHaveTransaction({ body: bodyOp(op.proxyTokensBurned), success: true })
        const after = await treasury.getTreasuryState()
        expect(before.totalTokens - after.totalTokens).toEqual(tokens)
        return before.totalCoins - after.totalCoins
    }

    async function pendingOf(round: bigint): Promise<bigint | undefined> {
        return (await treasury.getTreasuryState()).participations.get(round)?.pendingTake
    }

    // Σ min_payment over a participation's loans that are decided and not recovered, from the raw record.
    function agreed(p: Participation | undefined): bigint {
        let sum = 0n
        for (const d of [p?.staked, p?.recovering]) for (const r of d?.values() ?? []) sum += r.minPayment
        if (p?.accrued != null) {
            const accrued = p.accrued.beginParse().loadDictDirect(Dictionary.Keys.BigUint(256), requestDictionaryValue)
            for (const r of accrued.values()) sum += r.minPayment
        }
        return sum
    }

    async function setParticipations(participations: Dictionary<bigint, Participation>, extraBalance = 0n) {
        const state = await treasury.getTreasuryState()
        state.participations = participations
        await blockchain.setShardAccount(
            treasury.address,
            createShardAccount({
                workchain: 0,
                address: treasury.address,
                code,
                data: treasuryConfigToCell(state),
                balance: (await treasury.getBalance()) + extraBalance,
            }),
        )
    }

    // A lone 300000 loan against a 700000 pool: 400 as bid becomes ~933 on the whole stake.
    const lone: Bid = { name: 'borrower', loan: '300000', minPayment: '400', seatFee: '4', collateral: '1100' }

    // ---------------------------------------------------------------------------------------------
    // The price
    // ---------------------------------------------------------------------------------------------

    it('should mint at total_coins / total_tokens when no round owes', async () => {
        await deploy()
        const staker = await account('staker')
        const first = await deposit(staker, toNano('700000'))
        expect(first.tokens).toEqual((first.coins * first.before.totalTokens) / first.before.totalCoins)
        expect(await treasury.getPendingTake()).toEqual({ pendingTake: 0n, deciding: false })

        // an open round with a standing bid owes nothing yet
        const round = await openRound()
        await bid(round, [lone])
        expect(await pendingOf(round.until)).toEqual(0n)
        expect(await treasury.getPendingTake()).toEqual({ pendingTake: 0n, deciding: false })
        const second = await deposit(staker, toNano('12345.678901234'))
        expect(second.tokens).toEqual((second.coins * second.before.totalTokens) / second.before.totalCoins)

        // the same deposit on the code before this change mints the same tokens, to the nano
        await deploy({ previous: true })
        const previousStaker = await account('staker')
        const previousFirst = await deposit(previousStaker, toNano('700000'))
        expect(previousFirst.tokens).toEqual(
            (previousFirst.coins * previousFirst.before.totalTokens) / previousFirst.before.totalCoins,
        )
        expect(previousFirst.tokens).toEqual(first.tokens)
        const previousRound = await openRound()
        await bid(previousRound, [lone])
        const previousSecond = await deposit(previousStaker, toNano('12345.678901234'))
        expect(previousSecond.tokens).toEqual(second.tokens)
    })

    it('should mint at total_coins + pending take while a round owes, net of a 10% governance fee', async () => {
        await deploy({ governanceFee: TEN_PERCENT })
        const staker = await account('staker')
        await deposit(staker, toNano('700000'))
        const round = await openRound()
        await stake(round, [lone])
        const request = must(round.staked.get('borrower'))
        expect(request.accrueAmount).toBeGreaterThan(0n)
        const P = request.minPayment // the scaled, accrued min_payment
        expect(P).toBeGreaterThan(toNano('900'))
        expect(await pendingOf(round.until)).toEqual(P)
        const pNet = net(P, TEN_PERCENT)
        expect(await treasury.getPendingTake()).toEqual({ pendingTake: pNet, deciding: false })

        // an honest 1M depositor, who holds through the settlement
        const honest = await account('honest')
        const d = await deposit(honest, toNano('1000000'))
        const C = d.before.totalCoins
        const T = d.before.totalTokens
        expect(d.tokens).toEqual((d.coins * T) / (C + pNet))
        expect(d.tokens).toBeLessThan((d.coins * T) / C)

        await hold(round)
        await credit(round, (r) => r.minPayment) // the take is the agreed minimum
        const before = await treasury.getTreasuryState()
        await finish(round)
        const after = await treasury.getTreasuryState()
        // the round booked exactly P_net
        expect(after.totalCoins - before.totalCoins).toEqual(pNet)
        expect(await treasury.getPendingTake()).toEqual({ pendingTake: 0n, deciding: false })

        // the depositor keeps the value of the deposit, within 1 GRAM (in fact within a nano or two)
        const value = (d.tokens * after.totalCoins) / after.totalTokens
        expect(value - d.coins).toBeLessThanOrEqual(toNano('1'))
        expect(d.coins - value).toBeLessThanOrEqual(toNano('1'))
        expect(value - d.coins).toBeBetween(-10n, 10n)
        // and the holders before it receive all of P_net
        const holders = (T * after.totalCoins) / after.totalTokens
        expect(holders - C).toBeBetween(pNet - 10n, pNet + 10n)

        // the deposit's value is paid out in full on an unstake
        const paid = await unstakeAll(honest)
        expect(paid - d.coins).toBeBetween(-10n, 10n)
    })

    it('should sum the pending take of several owing rounds, and drop each as it settles', async () => {
        await deploy()
        const staker = await account('staker')
        await deposit(staker, toNano('700000'))
        const a = await openRound()
        await stake(a, [lone])
        const pa = must(a.staked.get('borrower')).minPayment

        // the next round, bid on while the first is still staked, an hour on
        await deposit(staker, toNano('700000'))
        blockchain.now = Number(now()) + 3600
        const b = await openRound()
        expect(b.until).toBeGreaterThan(a.until)
        await stake(b, [{ name: 'second', loan: '300000', minPayment: '300', seatFee: '3', collateral: '1100' }])
        expect(await treasury.getParticipation(a.until)).toMatchObject({ state: ParticipationState.Staked })
        const pb = must(b.staked.get('second')).minPayment
        expect(pb).toBeGreaterThan(toNano('300'))
        expect(await pendingOf(a.until)).toEqual(pa)
        expect(await pendingOf(b.until)).toEqual(pb)
        expect(await treasury.getPendingTake()).toEqual({ pendingTake: net(pa + pb, GOVERNANCE_FEE), deciding: false })

        const someone = await account('someone')
        const d1 = await deposit(someone, toNano('1000'))
        expect(d1.tokens).toEqual(
            (d1.coins * d1.before.totalTokens) / (d1.before.totalCoins + net(pa + pb, GOVERNANCE_FEE)),
        )

        await hold(a)
        await credit(a, (r) => r.minPayment)
        await finish(a)
        expect(await pendingOf(a.until)).toBeUndefined() // the settled round is gone
        expect(await treasury.getPendingTake()).toEqual({ pendingTake: net(pb, GOVERNANCE_FEE), deciding: false })
        const d2 = await deposit(someone, toNano('1000'))
        expect(d2.tokens).toEqual((d2.coins * d2.before.totalTokens) / (d2.before.totalCoins + net(pb, GOVERNANCE_FEE)))

        await hold(b)
        await credit(b, (r) => r.minPayment)
        await finish(b)
        expect(await treasury.getPendingTake()).toEqual({ pendingTake: 0n, deciding: false })
        const d3 = await deposit(someone, toNano('1000'))
        expect(d3.tokens).toEqual((d3.coins * d3.before.totalTokens) / d3.before.totalCoins)
    })

    // ---------------------------------------------------------------------------------------------
    // The decide window
    // ---------------------------------------------------------------------------------------------

    it('should refuse deposits while a round is distributing, from the participate external on', async () => {
        await deploy()
        const staker = await account('staker')
        await deposit(staker, toNano('700000'))
        const round = await openRound()
        await bid(round, [lone, { name: 'other', loan: '300000', minPayment: '300', seatFee: '3', collateral: '1100' }])
        electionTime(round)

        const depositor = await account('depositor')
        const iter = await blockchain.sendMessageIter(participateMessage(round), { allowParallel: true })
        const seen: string[] = []
        for (let step = await iter.next(); !step.done; step = await iter.next()) {
            const tx = step.value
            const body = tx.inMessage?.body ?? Cell.EMPTY
            const atTreasury = tx.inMessage?.info.dest?.toString() === treasury.address.toString()
            if (!atTreasury) continue
            const name = bodyOp(op.participateInElection)(body)
                ? 'participate'
                : bodyOp(op.decideLoanRequests)(body)
                  ? 'decide'
                  : bodyOp(op.processLoanRequests)(body)
                    ? 'process'
                    : 'other'
            const state = (await treasury.getParticipation(round.until)).state
            if (state !== ParticipationState.Distributing) continue
            seen.push(name)
            // the same block: the clock has not moved since the participate external
            const pending = await treasury.getPendingTake()
            expect(pending.deciding).toBe(true)
            const balanceBefore = (await blockchain.getContract(depositor.address)).balance
            const result = await treasury.sendDepositCoins(depositor.getSender(), {
                value: toNano('1000') + fees.depositCoinsFee,
            })
            expectRefused(result.transactions, depositor.address)
            const balanceAfter = (await blockchain.getContract(depositor.address)).balance
            expect(balanceBefore - balanceAfter).toBeLessThan(toNano('0.05')) // the value back, less gas
        }
        expect(seen).toEqual(['participate', 'decide'])
        await readStaked(round)
        expect(round.staked.size).toEqual(2)

        // once the round is staked, deposits are taken again, at the price with its pending take
        expect((await treasury.getPendingTake()).deciding).toBe(false)
        const d = await deposit(depositor, toNano('1000'))
        const P = must(round.staked.get('borrower')).minPayment + must(round.staked.get('other')).minPayment
        expect(d.tokens).toEqual((d.coins * d.before.totalTokens) / (d.before.totalCoins + net(P, GOVERNANCE_FEE)))
    })

    it('should refuse deposits between decide continuations and between process continuations', async () => {
        // 100 requests, the most the auction keeps, which takes decide and process several messages each
        await deploy()
        const count = 100
        const staker = await account('staker')
        await deposit(staker, toNano('1000'))
        const round = await openRound()
        await bid(round, [{ name: 'first', loan: '300000', minPayment: '50', seatFee: '0.5', collateral: '600', unsigned: true }])

        const state = await treasury.getTreasuryState()
        const participation = must(state.participations.get(round.until))
        const sorted = must(participation.sorted)
        const requests = must(participation.requests)
        for (let i = 1; i < count; i++) {
            const bucket = Dictionary.empty(Dictionary.Keys.BigUint(256), Dictionary.Values.Buffer(0)).set(
                BigInt(i),
                Buffer.from([]),
            )
            sorted.set(BigInt(i), bucket)
            requests.set(BigInt(i), {
                minPayment: toNano('50') + BigInt(i),
                borrowerRewardShare: 1799n,
                loanAmount: toNano('300000'),
                accrueAmount: 0n,
                stakeAmount: toNano('151'),
                requestFee: 0n,
                maxStake: 0n,
                newStakeMsg: emptyNewStakeMsg,
            })
        }
        participation.size = BigInt(count)
        state.participations.set(round.until, participation)
        state.totalBorrowersStake += toNano('151') * BigInt(count - 1)
        state.totalRequestFees += fees.requestLoanFee * BigInt(count - 1)
        // the pool's coins for every loan, paid in as deposits would have been
        state.totalCoins += toNano('300000') * BigInt(count)
        state.totalTokens += toNano('300000') * BigInt(count)
        await blockchain.setShardAccount(
            treasury.address,
            createShardAccount({
                workchain: 0,
                address: treasury.address,
                code,
                data: treasuryConfigToCell(state),
                balance:
                    (await treasury.getBalance()) +
                    (toNano('300000') + toNano('151') + fees.requestLoanFee) * BigInt(count),
            }),
        )
        electionTime(round)

        const depositor = await account('depositor')
        const iter = await blockchain.sendMessageIter(participateMessage(round), { allowParallel: true })
        const refusedAfter: string[] = []
        let decides = 0
        let processes = 0
        for (let step = await iter.next(); !step.done; step = await iter.next()) {
            const tx = step.value
            const body = tx.inMessage?.body ?? Cell.EMPTY
            if (tx.inMessage?.info.dest?.toString() !== treasury.address.toString()) continue
            if (bodyOp(op.decideLoanRequests)(body)) decides += 1
            if (bodyOp(op.processLoanRequests)(body)) processes += 1
            const p = (await treasury.getTreasuryState()).participations.get(round.until)
            if (p?.state !== ParticipationState.Distributing) continue
            // what decide has put in accrued so far is already counted, loan by loan
            expect(p.pendingTake).toEqual(agreed(p))
            refusedAfter.push(
                bodyOp(op.decideLoanRequests)(body)
                    ? 'decide'
                    : bodyOp(op.processLoanRequests)(body)
                      ? 'process'
                      : 'other',
            )
            const result = await treasury.sendDepositCoins(depositor.getSender(), {
                value: toNano('10') + fees.depositCoinsFee,
            })
            expectRefused(result.transactions, depositor.address)
        }
        expect(decides).toBeGreaterThanOrEqual(2)
        expect(processes).toBeGreaterThanOrEqual(2)
        // refused right after participate, after every decide message and after every process message but
        // the last, which ends distributing
        expect(refusedAfter.filter((n) => n === 'decide')).toHaveLength(decides)
        expect(refusedAfter.filter((n) => n === 'process')).toHaveLength(processes - 1)

        // the unsigned stakes came straight back from the elector; whatever is left still adds up
        const end = (await treasury.getTreasuryState()).participations.get(round.until)
        expect(end?.pendingTake ?? 0n).toEqual(agreed(end))
        expect((await treasury.getPendingTake()).deciding).toBe(false)
        const d = await deposit(depositor, toNano('10'))
        expect(d.result.transactions).toHaveTransaction({ body: bodyOp(op.proxyTokensMinted), success: true })
    })

    // ---------------------------------------------------------------------------------------------
    // Pending take through the states
    // ---------------------------------------------------------------------------------------------

    it('should keep the pending take through every state, and drop each loan as it is recovered', async () => {
        await deploy()
        const staker = await account('staker')
        await deposit(staker, toNano('700000'))
        const round = await openRound()
        await bid(round, [lone, { name: 'other', loan: '300000', minPayment: '300', seatFee: '3', collateral: '1100' }])
        expect(await pendingOf(round.until)).toEqual(0n) // open

        const walk: [ParticipationState, bigint | undefined, boolean][] = []
        const look = async () => {
            const p = (await treasury.getTreasuryState()).participations.get(round.until)
            const getter = await treasury.getPendingTake()
            walk.push([must(p?.state), p?.pendingTake, getter.deciding])
            // the getter is the net sum over the owing states, and nothing otherwise
            const owing =
                p?.state != null && p.state > ParticipationState.Open && p.state < ParticipationState.ReadyToBurn
            expect(getter.pendingTake).toEqual(owing ? net(p.pendingTake ?? 0n, GOVERNANCE_FEE) : 0n)
            return p
        }

        electionTime(round)
        const iter = await blockchain.sendMessageIter(participateMessage(round), { allowParallel: true })
        for (let step = await iter.next(); !step.done; step = await iter.next()) {
            if (step.value.inMessage?.info.dest?.toString() === treasury.address.toString()) await look()
        }
        await readStaked(round)
        const m1 = must(round.staked.get('borrower')).minPayment
        const m2 = must(round.staked.get('other')).minPayment
        expect(walk.map(([s, p]) => [s, p])).toEqual([
            [ParticipationState.Distributing, 0n], // participate: the round's amount is fixed, nothing decided
            [ParticipationState.Distributing, m1 + m2], // decide: both loans entered accrued
            [ParticipationState.Staked, m1 + m2], // process
        ])
        expect(walk.map(([, , deciding]) => deciding)).toEqual([true, true, false])

        setConfig(blockchain, config.currentValidators, createVset(0n, 1n))
        await treasury.sendVsetChanged({ roundSince: round.until })
        expect((await look())?.state).toEqual(ParticipationState.Validating)
        setConfig(blockchain, config.currentValidators, createVset(1n, 2n))
        await treasury.sendVsetChanged({ roundSince: round.until })
        expect((await look())?.state).toEqual(ParticipationState.Held)
        expect(walk.slice(-2).map(([, p]) => p)).toEqual([m1 + m2, m1 + m2])
        blockchain.now = Number(must((await treasury.getParticipation(round.until)).stakeHeldUntil))

        await credit(round, (r) => r.minPayment)
        walk.length = 0
        const recovered: bigint[] = []
        const finishing = await blockchain.sendMessageIter(finishMessage(round), { allowParallel: true })
        for (let step = await finishing.next(); !step.done; step = await finishing.next()) {
            const tx = step.value
            if (tx.inMessage?.info.dest?.toString() !== treasury.address.toString()) continue
            const p = (await treasury.getTreasuryState()).participations.get(round.until)
            if (p == null) break // last_bill_burned removed the settled round
            await look()
            if (bodyOp(op.recoverStakeResult)(tx.inMessage.body)) recovered.push(must(p.pendingTake))
        }
        expect(walk[0].slice(0, 2)).toEqual([ParticipationState.Recovering, m1 + m2]) // finish_participation
        expect(walk[1].slice(0, 2)).toEqual([ParticipationState.Recovering, m1 + m2]) // recover_stakes
        // minus each loan as it is recovered, 0 after the last; the order is the recovery order
        expect(recovered).toHaveLength(2)
        expect([m1 + m2 - recovered[0], recovered[0]].sort()).toEqual([m1, m2].sort())
        expect(recovered[1]).toEqual(0n)
        for (const [state, p] of walk.slice(recovered.length + 2)) {
            expect(state === ParticipationState.ReadyToBurn || state === ParticipationState.Burning).toBe(true)
            expect(p).toEqual(0n)
        }
        expect(await pendingOf(round.until)).toBeUndefined()
        expect(await treasury.getPendingTake()).toEqual({ pendingTake: 0n, deciding: false })
    })

    it('should drop an instantly rejected stake from the pending take', async () => {
        await deploy()
        const staker = await account('staker')
        await deposit(staker, toNano('700000'))
        const round = await openRound()
        await bid(round, [
            lone,
            { name: 'unsigned', loan: '300000', minPayment: '300', seatFee: '3', collateral: '1100', unsigned: true },
        ])
        electionTime(round)
        const iter = await blockchain.sendMessageIter(participateMessage(round), { allowParallel: true })
        let decided: bigint | undefined
        let rejected = false
        for (let step = await iter.next(); !step.done; step = await iter.next()) {
            const tx = step.value
            if (tx.inMessage?.info.dest?.toString() !== treasury.address.toString()) continue
            const p = (await treasury.getTreasuryState()).participations.get(round.until)
            if (bodyOp(op.decideLoanRequests)(tx.inMessage.body)) decided = p?.pendingTake
            if (bodyOp(op.recoverStakeResult)(tx.inMessage.body)) rejected = true
        }
        expect(rejected).toBe(true)
        const p = (await treasury.getTreasuryState()).participations.get(round.until)
        const kept = must(p?.staked?.get(idOf(must(round.borrowers.get('borrower')).address)))
        expect(p?.staked?.size).toEqual(1)
        expect(must(decided)).toBeGreaterThan(kept.minPayment)
        // the rejected loan's agreed take left with it, the staked one's stays
        expect(p?.pendingTake).toEqual(kept.minPayment)
        expect(await treasury.getPendingTake()).toEqual({
            pendingTake: net(kept.minPayment, GOVERNANCE_FEE),
            deciding: false,
        })
    })

    // ---------------------------------------------------------------------------------------------
    // Round trips across a settlement
    // ---------------------------------------------------------------------------------------------

    // Deposits 1M right before finish_participation, settles the round with each loan paying
    // `reward(request)` on top of its stake, and unstakes at once. Returns the gain and what it rests on.
    async function roundTrip(previous: boolean, reward: (r: Request) => bigint) {
        await deploy({ previous })
        const staker = await account('staker')
        await deposit(staker, toNano('700000'))
        const round = await openRound()
        await stake(round, [lone])
        await hold(round)
        await credit(round, reward)

        const tripper = await account('tripper')
        const d = await deposit(tripper, toNano('1000000'))
        const P = must(round.staked.get('borrower')).minPayment
        const beforeFinish = await treasury.getTreasuryState()
        await finish(round)
        const afterFinish = await treasury.getTreasuryState()
        const booked = afterFinish.totalCoins - beforeFinish.totalCoins
        const paid = await unstakeAll(tripper)
        return { gain: paid - d.coins, c: d.coins, C: d.before.totalCoins, P, booked, tokens: d.tokens }
    }

    it('should return the deposit on a round trip across a settlement at the agreed minimum', async () => {
        const now = await roundTrip(false, (r) => r.minPayment)
        const pNet = net(now.P, GOVERNANCE_FEE)
        expect(now.booked).toEqual(pNet) // the take was the agreed minimum
        // the depositor gets back what was deposited, to the rounding
        expect(now.gain).toBeLessThanOrEqual(toNano('1'))
        expect(now.gain).toBeBetween(-10n, 10n)

        // the code before this change, the same sequence: the gain is c * P_net / (C + c)
        const before = await roundTrip(true, (r) => r.minPayment)
        const pNetBefore = net(before.P, GOVERNANCE_FEE) // the same to a few nano: the balances, and so the accrual, differ by the fees
        expect(before.booked).toEqual(pNetBefore)
        const expected = (before.c * pNetBefore) / (before.C + before.c)
        expect(expected).toBeGreaterThan(toNano('500'))
        expect(before.gain).toBeBetween(expected - expected / 100n, expected + expected / 100n)
        console.info(
            'round trip of 1M across a settlement at the agreed minimum (P_net %s GRAM): gain %s GRAM now, %s GRAM before',
            (Number(pNet) / 1e9).toFixed(3),
            (Number(now.gain) / 1e9).toFixed(9),
            (Number(before.gain) / 1e9).toFixed(3),
        )
    })

    it('should share only the take above the agreed minimum on a round trip', async () => {
        // a reward of three times the minimum: the pool takes 97.255% of it, about 2.9 times the minimum
        const trip = await roundTrip(false, (r) => r.minPayment * 3n)
        const pNet = net(trip.P, GOVERNANCE_FEE)
        const E = trip.booked - pNet
        expect(E).toBeGreaterThan(pNet)
        const expected = (trip.c * E) / (trip.C + trip.c + pNet)
        expect(trip.gain).toBeBetween(expected - expected / 100n, expected + expected / 100n)
    })

    it('should leave no pending take negative after a loss round, and have charged its depositors more, never less', async () => {
        await deploy()
        const staker = await account('staker')
        await deposit(staker, toNano('700000'))
        const round = await openRound()
        await stake(round, [lone])
        await hold(round)
        // the stake comes back short by half the collateral: the pool can take at most what is left of it,
        // ~250, against an agreed ~933
        const request = must(round.staked.get('borrower'))
        await credit(round, (r) => -r.stakeAmount / 2n)

        const depositor = await account('depositor')
        const d = await deposit(depositor, toNano('1000000'))
        const plain = (d.coins * d.before.totalTokens) / d.before.totalCoins
        expect(d.tokens).toBeLessThan(plain) // fewer tokens than at the plain rate, never more

        const beforeFinish = await treasury.getTreasuryState()
        await finish(round)
        const after = await treasury.getTreasuryState()
        const booked = after.totalCoins - beforeFinish.totalCoins
        expect(booked).toBeLessThan(net(request.minPayment, GOVERNANCE_FEE))
        expect(booked).toBeGreaterThan(0n)
        for (const p of after.participations.values()) expect(p.pendingTake ?? 0n).toBeGreaterThanOrEqual(0n)
        expect(await treasury.getPendingTake()).toEqual({ pendingTake: 0n, deciding: false })
        // the depositor was charged a little too much, and that went to the holders
        const value = (d.tokens * after.totalCoins) / after.totalTokens
        expect(value).toBeLessThan(d.coins)
    })

    // ---------------------------------------------------------------------------------------------
    // No deposit bills, and the removed switch
    // ---------------------------------------------------------------------------------------------

    it('should never send proxy_save_coins or mint_bill from a deposit, in any participation state', async () => {
        await deploy()
        const staker = await account('staker')
        await deposit(staker, toNano('1000'))
        for (const state of [
            ParticipationState.Open,
            ParticipationState.Staked,
            ParticipationState.Validating,
            ParticipationState.Held,
            ParticipationState.Recovering,
            ParticipationState.ReadyToBurn,
            ParticipationState.Burning,
        ]) {
            const participations = Dictionary.empty(Dictionary.Keys.BigUint(32), participationDictionaryValue)
                .set(1000n, { state, pendingTake: toNano('7') })
                .set(2000n, { state: ParticipationState.Open })
            await setParticipations(participations)
            const d = await deposit(staker, toNano('10'))
            expect(d.result.transactions).toHaveTransaction({ body: bodyOp(op.proxyTokensMinted), success: true })
            expect(d.result.transactions).not.toHaveTransaction({ body: bodyOp(op.proxySaveCoins) })
            expect(d.result.transactions).not.toHaveTransaction({ body: bodyOp(op.mintBill) })
            expect(d.result.transactions).not.toHaveTransaction({ success: false })
            expect(d.after.totalStaking).toEqual(0n)
            const owing = state > ParticipationState.Open && state < ParticipationState.ReadyToBurn
            const pNet = owing ? net(toNano('7'), GOVERNANCE_FEE) : 0n
            expect(d.tokens).toEqual((d.coins * d.before.totalTokens) / (d.before.totalCoins + pNet))
        }
        // distributing refuses instead
        await setParticipations(
            Dictionary.empty(Dictionary.Keys.BigUint(32), participationDictionaryValue).set(1000n, {
                state: ParticipationState.Distributing,
            }),
        )
        const refused = await treasury.sendDepositCoins(staker.getSender(), {
            value: toNano('10') + fees.depositCoinsFee,
        })
        expectRefused(refused.transactions, staker.address)
        expect((await treasury.getTreasuryState()).totalStaking).toEqual(0n)
    })

    it('should complete a deposit on exactly the deposit fee with eight rounds owing', async () => {
        await deploy()
        const staker = await account('staker')
        await deposit(staker, toNano('1000'))
        const participations = Dictionary.empty(Dictionary.Keys.BigUint(32), participationDictionaryValue)
        for (let i = 1n; i <= 8n; i++) {
            participations.set(i * 1000n, { state: ParticipationState.Validating, pendingTake: toNano('1') * i })
        }
        await setParticipations(participations)
        const result = await treasury.sendDepositCoins(staker.getSender(), {
            value: fees.depositCoinsFee + toNano('1'),
            coins: toNano('1'),
        })
        expect(result.transactions).toHaveTransaction({ body: bodyOp(op.tokensMinted), success: true })
        expect(result.transactions).not.toHaveTransaction({ success: false })
        expect(result.transactions).not.toHaveTransaction({ aborted: true })
    })

    it('should refuse the retired set_instant_mint from the governor and the halter, and report instant mint', async () => {
        await deploy()
        for (const sender of [governor, halter]) {
            const before = await blockchain.getContract(treasury.address)
            const dataBefore = before.account.account?.storage.state
            const result = await treasury.sendMessage(sender.getSender(), {
                value: '0.1',
                body: beginCell().storeUint(0x535b09d2, 32).storeUint(0, 64).storeBit(false).endCell(),
            })
            expect(result.transactions).toHaveTransaction({
                from: sender.address,
                to: treasury.address,
                success: false,
                exitCode: err.invalidOp,
            })
            expect(result.transactions).toHaveTransaction({
                from: treasury.address,
                to: sender.address,
                inMessageBounced: true,
            })
            const after = await blockchain.getContract(treasury.address)
            const dataAfter = after.account.account?.storage.state
            const hash = (s: typeof dataAfter) => (s?.type === 'active' ? s.state.data?.hash().toString('hex') : 'none')
            expect(hash(dataAfter)).toEqual(hash(dataBefore))
        }
        expect((await treasury.getTreasuryState()).instantMint).toBe(true)
    })

    it('should refuse retry_mint_bill for a deposit bill, and still mint an unstake bill', async () => {
        await deploy()
        const staker = await account('staker')
        await deposit(staker, toNano('1000'))
        await setParticipations(
            Dictionary.empty(Dictionary.Keys.BigUint(32), participationDictionaryValue).set(1000n, {
                state: ParticipationState.Staked,
            }),
        )
        const collection = await treasury.getCollectionAddress(1000n)
        const opts = {
            value: '1',
            roundSince: 1000n,
            amount: toNano('1'),
            owner: staker.address,
            parent: parent.address,
            ownershipAssignedAmount: 0n,
        }
        const refused = await treasury.sendRetryMintBill(governor.getSender(), { ...opts, unstake: false })
        expect(refused.transactions).toHaveTransaction({
            from: governor.address,
            to: treasury.address,
            body: bodyOp(op.retryMintBill),
            success: false,
            exitCode: err.invalidParameters,
        })
        expect(refused.transactions).not.toHaveTransaction({ to: collection })

        const minted = await treasury.sendRetryMintBill(governor.getSender(), { ...opts, unstake: true })
        expect(minted.transactions).toHaveTransaction({
            from: treasury.address,
            to: collection,
            body: bodyOp(op.mintBill),
            success: true,
        })
    })
})
