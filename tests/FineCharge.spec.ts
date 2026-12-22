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
import '@ton/test-utils'
import { readFileSync } from 'fs'
import {
    accumulateFees,
    bodyOp,
    createNewStakeMsg,
    createVset,
    getElector,
    logTotalFees,
    setConfig,
    updateFeeConfig,
    measuredRatesForFloor,
} from './helper'
import { config, err, op } from '../wrappers/common'
import {
    ParticipationState,
    Request,
    Treasury,
    TreasuryFees,
    emptyDictionaryValue,
    parkedAnswers,
    participationDictionaryValue,
    treasuryConfigToCell,
} from '../wrappers/Treasury'
import { createElectionConfig, electorConfigToCell } from '../wrappers/elector-test/Elector'
import { Parent } from '../wrappers/Parent'
import { buildBlockchainLibraries, exportLibCode } from '../wrappers/Librarian'

// The fine charge and the batch settlement of docs/specs/2026-12-16-recovery-retry-and-governance-guards.md,
// Decisions 8 to 11. While a round is recovering, every answer parks; once no answer is outstanding the
// treasury settles them all in a self-message chain, and charges a loan whose elector reward fell short of
// the round's best yield (the reference) by more than the tolerance, at most one fine, to its collateral.
//
// The rounds here run against the real loan contract and the sandbox elector, whose credits each test sets:
// a loan's credit is its whole stake (loan, top-up and collateral) plus a reward, so its elector value is that
// less the recovery leg's fees, which are the same for every loan. The settlement figures are checked against
// a model of the live code's arithmetic (liveSettlement below), which the fine charge only feeds a larger
// reward to.

const repaymentTopic = 0x2n
const finishTopic = 0x3n
const deficitTopic = 0x5n
const yieldPerMillion = 630n // GRAM of elector reward per 1M GRAM of stake

describe('FineCharge', () => {
    let electorCode: Cell
    let treasuryCode: Cell
    let parentCode: Cell
    let walletCode: Cell
    let collectionCode: Cell
    let billCode: Cell
    let loanCode: Cell
    let oldLoanCode: Cell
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
        // the loan code live on mainnet before this release (e0b8d215...), which reports no elector value
        const mainOldLoanCode = Cell.fromBoc(readFileSync(__dirname + '/fixtures/loan-e0b8d215-code.boc'))[0]
        walletCode = exportLibCode(mainWalletCode)
        collectionCode = exportLibCode(mainCollectionCode)
        billCode = exportLibCode(mainBillCode)
        loanCode = exportLibCode(mainLoanCode)
        oldLoanCode = exportLibCode(mainOldLoanCode)
        blockchainLibs = buildBlockchainLibraries([
            mainWalletCode,
            mainCollectionCode,
            mainBillCode,
            mainLoanCode,
            mainOldLoanCode,
        ])
    })

    let blockchain: Blockchain
    let halter: SandboxContract<TreasuryContract>
    let governor: SandboxContract<TreasuryContract>
    let recipient: SandboxContract<TreasuryContract>
    let treasury: SandboxContract<Treasury>
    let fees: TreasuryFees
    let electorAddress: Address
    const governanceFee = 4096n

    async function deployTreasury(codeOfLoans: Cell) {
        treasury = blockchain.openContract(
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
                        codeOfLoans,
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
                    // 10%, so every loan pays a burn, at least fee::min_burn
                    borrowerFee: 6553n,
                    // 200 GRAM per 1M lent: the pool's share of a full reward is well above it
                    ...measuredRatesForFloor(200000n),
                    rewardShare: 1799n,
                    minSeatRate: 0n,
                    seatFeeRecipient: null,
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
        // the seat fee recipient is written into the config directly, so a seat fee leaves as its own message
        const state = await treasury.getTreasuryState()
        state.seatFeeRecipient = recipient.address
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
        fees = await treasury.getTreasuryFees(0n)
    }

    beforeEach(async () => {
        blockchain = await Blockchain.create()
        blockchain.libs = blockchainLibs
        updateFeeConfig(blockchain)
        halter = await blockchain.treasury('halter')
        governor = await blockchain.treasury('governor')
        recipient = await blockchain.treasury('recipient')
        electorAddress = getElector(blockchain)
        await deployTreasury(loanCode)
    })

    function addressKey(address: Address): bigint {
        return BigInt('0x' + address.hash.toString('hex'))
    }

    interface Bid {
        loanAmount: string
        collateral: string
        seatFee: string
        maxStake?: string
    }

    interface Lent {
        borrower: Address
        loan: Address
        key: bigint
    }

    interface Round {
        roundSince: bigint
        lent: Lent[]
        participate: SendMessageResult
    }

    // Deposits `deposit` and places the bids; electAt says what the elector does with a new stake (the round's
    // roundSince to accept and hold it, 0 to bounce it straight back). beforeStake runs once the bids stand,
    // with every bid's loan address, before participate_in_election deploys the loans.
    async function stageRound(
        bids: Bid[],
        deposit: string,
        options: { instantRejection?: boolean; beforeStake?: (loans: Address[]) => Promise<void> } = {},
    ): Promise<Round> {
        const times = await treasury.getTimes()
        const electedFor = times.nextRoundSince - times.currentRoundSince
        const since1 = BigInt(Math.floor(Date.now() / 1000))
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
                data: electorConfigToCell({
                    currentElection: createElectionConfig({ electAt: options.instantRejection ? 0n : until1 }),
                }),
                balance: toNano('1'),
            }),
        )

        const placed: Lent[] = []
        for (const [index, bid] of bids.entries()) {
            const borrower = await blockchain.treasury('borrower' + index.toString())
            const loan = await treasury.getLoanAddress(borrower.address, until1)
            const result = await treasury.sendRequestLoanV2(borrower.getSender(), {
                value: toNano(bid.collateral) + fees.requestLoanFee,
                roundSince: until1,
                loanAmount: bid.loanAmount,
                seatFee: bid.seatFee,
                maxStake: bid.maxStake ?? '0',
                newStakeMsg: await createNewStakeMsg(loan, until1),
            })
            expect(result.transactions).toHaveTransaction({ to: treasury.address, success: true })
            placed.push({ borrower: borrower.address, loan, key: addressKey(borrower.address) })
        }
        await options.beforeStake?.(placed.map((p) => p.loan))

        const since2 = BigInt(Math.floor(Date.now() / 1000)) - times.participateSince + times.currentRoundSince
        setConfig(blockchain, config.currentValidators, createVset(since2, since2 + electedFor))
        setConfig(blockchain, config.nextValidators, null)
        const participate = await treasury.sendParticipateInElection({ roundSince: until1 })

        let lent = placed
        if (!options.instantRejection) {
            const participation = await treasury.getParticipation(until1)
            lent = placed.filter((p) => participation.staked?.has(p.key) ?? false)
        }
        return { roundSince: until1, lent, participate }
    }

    // The round's two vset changes, then the clock moved to its stake_held_until.
    async function validate(round: Round) {
        setConfig(blockchain, config.currentValidators, createVset(0n, 1n))
        await treasury.sendVsetChanged({ roundSince: round.roundSince })
        setConfig(blockchain, config.currentValidators, createVset(1n, 2n))
        await treasury.sendVsetChanged({ roundSince: round.roundSince })
        const participation = await treasury.getParticipation(round.roundSince)
        expect(participation.state).toBe(ParticipationState.Held)
        blockchain.now = Number(participation.stakeHeldUntil ?? 0n)
    }

    // A third vset change, so the round's vset is neither the current nor the previous one and
    // send_message_to_loan accepts a pull.
    function passRoundVset() {
        setConfig(blockchain, config.currentValidators, createVset(2n, 3n))
        setConfig(blockchain, 32n, createVset(3n, 4n))
    }

    async function requestsOf(round: Round): Promise<Map<bigint, Request>> {
        const participation = await treasury.getParticipation(round.roundSince)
        const requests = new Map<bigint, Request>()
        for (const lent of round.lent) {
            const request = participation.staked?.get(lent.key) ?? participation.recovering?.get(lent.key)
            if (request == null) throw new Error('the loan is not staked')
            requests.set(lent.key, request)
        }
        return requests
    }

    function stakeBase(request: Request): bigint {
        return request.loanAmount + request.accrueAmount + request.stakeAmount
    }

    // The round's credit for a loan: its whole stake, plus a reward of yieldPerMillion per 1M, plus `extra`.
    function creditOf(request: Request, extra = 0n): bigint {
        return stakeBase(request) + (stakeBase(request) * yieldPerMillion) / 1000000n + extra
    }

    // Replaces the elector's state with these credits (a loan missing has nothing to give yet).
    async function setElector(round: Round, credits: Map<Address, bigint>) {
        const creditDict = Dictionary.empty(Dictionary.Keys.BigUint(256), Dictionary.Values.BigVarUint(4))
        let total = 0n
        for (const [loan, amount] of credits) {
            creditDict.set(addressKey(loan), amount)
            total += amount
        }
        await blockchain.setShardAccount(
            electorAddress,
            createShardAccount({
                workchain: -1,
                address: electorAddress,
                code: electorCode,
                data: electorConfigToCell({
                    currentElection: createElectionConfig({ electAt: round.roundSince }),
                    credits: creditDict,
                }),
                balance: total + toNano('1'),
            }),
        )
    }

    // Credits for the round's loans, by index: each loan's whole stake and the round's reward, plus `extra`.
    async function creditsFor(round: Round, extra: (index: number, request: Request) => bigint | null = () => 0n) {
        const requests = await requestsOf(round)
        const credits = new Map<Address, bigint>()
        round.lent.forEach((lent, index) => {
            const request = requests.get(lent.key)
            if (request == null) throw new Error('no request')
            const more = extra(index, request)
            if (more != null) credits.set(lent.loan, creditOf(request, more))
        })
        return credits
    }

    interface Repayment {
        incoming: bigint
        newCoins: bigint
        fee: bigint
        loanResult: bigint
        burn: bigint
    }

    function repayments(transactions: { externals: SendMessageResult['externals'] }[]): Map<bigint, Repayment> {
        const out = new Map<bigint, Repayment>()
        for (const result of transactions) {
            for (const ext of result.externals) {
                if ((ext.info.dest as { value?: bigint } | undefined)?.value !== repaymentTopic) continue
                const s = ext.body.beginParse()
                s.loadUint(32)
                const incoming = s.loadCoins()
                s.loadCoins()
                s.loadCoins()
                const repayment = {
                    incoming,
                    newCoins: s.loadCoins(),
                    fee: s.loadCoins(),
                    loanResult: s.loadCoins(),
                    burn: s.loadCoins(),
                }
                const key = addressKey(s.loadAddress())
                expect(out.has(key)).toBe(false) // a loan is booked once
                out.set(key, repayment)
            }
        }
        return out
    }

    function logs(result: SendMessageResult, topic: bigint): Cell[] {
        return result.externals
            .filter((ext) => (ext.info.dest as { value?: bigint } | undefined)?.value === topic)
            .map((ext) => ext.body)
    }

    // The value of every message the treasury sent with this op, to this destination when given.
    function sent(result: { transactions: BlockchainTransaction[] }, sentOp: number, destination?: Address): bigint[] {
        return result.transactions
            .filter(
                (tx) =>
                    tx.inMessage?.info.type === 'internal' &&
                    tx.inMessage.info.src.equals(treasury.address) &&
                    (destination == null || tx.inMessage.info.dest.equals(destination)) &&
                    bodyOp(sentOp)(tx.inMessage.body),
            )
            .map((tx) => (tx.inMessage?.info.type === 'internal' ? tx.inMessage.info.value.coins : 0n))
    }

    interface Answer {
        incoming: bigint
        electorValue: bigint | undefined
    }

    // Every recover_stake_result the treasury got from a loan: its value and the elector value it reported.
    function answersIn(results: { transactions: BlockchainTransaction[] }[]): Map<bigint, Answer> {
        const out = new Map<bigint, Answer>()
        for (const result of results) {
            for (const tx of result.transactions) {
                if (tx.inMessage?.info.type !== 'internal') continue
                if (!tx.inMessage.info.dest.equals(treasury.address)) continue
                if (!bodyOp(op.recoverStakeResult)(tx.inMessage.body)) continue
                const s = tx.inMessage.body.beginParse()
                s.loadUintBig(32 + 64)
                s.loadBit()
                const key = addressKey(s.loadAddress())
                s.loadUint(32)
                const electorValue = s.remainingBits > 0 ? s.loadCoins() : undefined
                out.set(key, { incoming: tx.inMessage.info.value.coins, electorValue })
            }
        }
        return out
    }

    // The recover_stake_fee the treasury attached to a proxy_recover_stake: the delivered value plus the whole
    // forward fee, of which the message carries what is left after the first fraction (21845 / 65536).
    function recoverStakeFee(results: { transactions: BlockchainTransaction[] }[]): bigint {
        for (const result of results) {
            for (const tx of result.transactions) {
                if (tx.inMessage?.info.type !== 'internal') continue
                if (!tx.inMessage.info.src.equals(treasury.address)) continue
                if (!bodyOp(op.proxyRecoverStake)(tx.inMessage.body)) continue
                const remaining = tx.inMessage.info.forwardFee
                for (let whole = remaining; whole < remaining * 2n; whole++) {
                    if (whole - (whole * 21845n) / 65536n === remaining) {
                        return tx.inMessage.info.value.coins + whole
                    }
                }
            }
        }
        throw new Error('no proxy_recover_stake')
    }

    interface Settlement {
        newCoins: bigint
        fee: bigint
        loanResult: bigint
        burn: bigint
        seat: bigint
        shortfall: bigint
        reserve: bigint
    }

    // The live code's settlement of one loan, with the fine charge added to the reward its pool take, burn
    // base and measured test read (0 gives the live code exactly). `waived` is a fully charged answer, whose pool
    // take is its share of the charged reward with no floor.
    function liveSettlement(request: Request, incoming: bigint, rsf: bigint, fine = 0n, waived = false): Settlement {
        const share = request.borrowerRewardShare
        const lent = request.loanAmount + request.accrueAmount
        let stake = request.stakeAmount
        const reward = incoming - lent - stake - rsf
        let burn = 0n
        let seat: bigint
        if (reward >= 0n) {
            const charged = reward + fine
            const poolShare = (charged * (65535n - share)) / 65535n
            const waivedTake = max(poolShare, (request.minPayment * 9n + 9n) / 10n)
            const take = min(waived ? waivedTake : max(request.minPayment, poolShare), reward + stake)
            stake += reward - take
            if (request.requestFee > 0n) {
                const burnBase = (charged * share) / 65535n
                burn = min(stake, max(toNano('1'), (burnBase * request.requestFee) / 65535n))
                stake -= burn
            }
            seat = min(stake, request.seatFee ?? 0n)
            stake -= seat
            const fee = (take * governanceFee) / 65535n
            return {
                newCoins: take - fee,
                fee,
                loanResult: stake,
                burn,
                seat,
                shortfall: 0n,
                reserve: lent + take - fee,
            }
        }
        const compensation = min(stake, -reward)
        const shortfall = -reward - compensation
        stake -= compensation
        const take = min(stake, request.minPayment)
        stake -= take
        if (request.requestFee > 0n) {
            burn = min(stake, toNano('1'))
            stake -= burn
        }
        seat = min(stake, request.seatFee ?? 0n)
        stake -= seat
        const fee = (take * governanceFee) / 65535n
        const reserve = max(0n, incoming - stake - burn - seat - fee - rsf)
        return { newCoins: take - fee, fee, loanResult: stake, burn, seat, shortfall, reserve }
    }

    // The fine charge of every loan of a round, worked out from its answers as Decision 9 says, and the loans whose
    // answer was fully charged (the floor waived): reward not negative, elected, and a gap within the tolerance or
    // within one fine.
    async function fineModel(
        requests: Map<bigint, Request>,
        answers: Map<bigint, Answer>,
        rsf: bigint,
    ): Promise<{ charges: Map<bigint, bigint>; waived: Set<bigint> }> {
        const keys = [...answers.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
        let referenceYield = 0n
        const electorReward = (key: bigint) => {
            const request = requests.get(key)
            const answer = answers.get(key)
            if (request == null || answer == null) throw new Error('no request')
            return (answer.electorValue ?? 0n) - stakeBase(request)
        }
        for (const key of keys) {
            const request = requests.get(key)
            if (request == null) throw new Error('no request')
            const reward = electorReward(key)
            if (reward > toNano('1')) {
                const loanYield = (reward * 1000000000n) / stakeBase(request)
                if (loanYield > referenceYield) referenceYield = loanYield
            }
        }
        const charges = new Map<bigint, bigint>()
        const waived = new Set<bigint>()
        for (const key of keys) {
            const request = requests.get(key)
            const answer = answers.get(key)
            if (request == null || answer == null) throw new Error('no request')
            const base = stakeBase(request)
            const reward = answer.incoming - base - rsf
            let charge = 0n
            if (reward >= 0n && electorReward(key) > toNano('1')) {
                const gap = (referenceYield * base) / 1000000000n - electorReward(key)
                const oneFine = await treasury.getMaxPunishment(base)
                if (gap > toNano('2') + base / 1000000n) {
                    charge = min(gap, oneFine)
                }
                if (gap <= toNano('2') + base / 1000000n || gap <= oneFine) waived.add(key)
            }
            charges.set(key, charge)
        }
        return { charges, waived }
    }

    async function fineCharges(
        requests: Map<bigint, Request>,
        answers: Map<bigint, Answer>,
        rsf: bigint,
    ): Promise<Map<bigint, bigint>> {
        return (await fineModel(requests, answers, rsf)).charges
    }

    // Checks every loan's repayment against the live code's settlement with the given charges (0 when absent),
    // and the seat fees sent against the model's.
    function expectSettled(
        results: SendMessageResult[],
        requests: Map<bigint, Request>,
        rsf: bigint,
        charges = new Map<bigint, bigint>(),
        waived = new Set<bigint>(),
    ) {
        const answers = answersIn(results)
        const booked = repayments(results)
        expect(new Set(booked.keys())).toEqual(new Set(requests.keys()))
        const seats: bigint[] = []
        for (const [key, request] of requests) {
            const answer = answers.get(key)
            const repayment = booked.get(key)
            if (answer == null || repayment == null) throw new Error('no answer')
            const expected = liveSettlement(request, answer.incoming, rsf, charges.get(key) ?? 0n, waived.has(key))
            expect(repayment).toEqual({
                incoming: answer.incoming,
                newCoins: expected.newCoins,
                fee: expected.fee,
                loanResult: expected.loanResult,
                burn: expected.burn,
            })
            if (expected.seat > 0n) seats.push(expected.seat)
        }
        const sentSeats = results.flatMap((result) => sent(result, op.takeSeatFee, recipient.address))
        expect(sentSeats.sort()).toEqual(seats.sort())
    }

    // Every treasury transaction ran its compute and action phases to the end, with nothing skipped.
    function expectTreasuryClean(result: { transactions: BlockchainTransaction[] }) {
        for (const tx of result.transactions) {
            if (tx.address !== addressKey(treasury.address)) continue
            const desc = tx.description
            if (desc.type !== 'generic') continue
            expect(desc.computePhase.type === 'vm' && desc.computePhase.success).toBe(true)
            expect(desc.actionPhase?.success ?? true).toBe(true)
            expect(desc.actionPhase?.skippedActions ?? 0).toBe(0)
        }
    }

    async function treasuryData(): Promise<Cell> {
        const account = (await blockchain.getContract(treasury.address)).accountState
        if (account?.type !== 'active' || account.state.data == null) throw new Error('no data')
        return account.state.data
    }

    function must<V>(value: V | undefined | null): V {
        if (value == null) throw new Error('expected a value')
        return value
    }

    function min(a: bigint, b: bigint) {
        return a < b ? a : b
    }

    function max(a: bigint, b: bigint) {
        return a > b ? a : b
    }

    const threeBids: Bid[] = [
        { loanAmount: '300000', collateral: '200', seatFee: '5' },
        { loanAmount: '300000', collateral: '200', seatFee: '6' },
        { loanAmount: '300000', collateral: '200', seatFee: '7' },
    ]

    async function threeLoans() {
        const round = await stageRound(threeBids, '1000000')
        expect(round.lent).toHaveLength(3)
        await validate(round)
        return round
    }

    it('should charge a fined loan its fine, leaving the pool take and the burn as without it', async () => {
        const round = await threeLoans()
        const requests = await requestsOf(round)
        const snapshot = blockchain.snapshot()

        await setElector(round, await creditsFor(round))
        const unfined = await treasury.sendFinishParticipation({ roundSince: round.roundSince })
        expectTreasuryClean(unfined)
        const unfinedRepayments = repayments([unfined])

        await blockchain.loadFrom(snapshot)
        await setElector(round, await creditsFor(round, (index) => (index === 1 ? -toNano('101') : 0n)))
        const fined = await treasury.sendFinishParticipation({ roundSince: round.roundSince })
        expectTreasuryClean(fined)
        // every answer parked, and one batch message settled them all
        expect(sent(fined, op.settleParkedLoans)).toHaveLength(1)
        expect(logs(fined, repaymentTopic)).toHaveLength(3)
        expect(sent(fined, op.burnAll)).toHaveLength(1)
        expect((await treasury.getTreasuryState()).participations.size).toBe(0)

        const rsf = recoverStakeFee([fined])
        const charges = await fineCharges(requests, answersIn([fined]), rsf)
        const finedKey = round.lent[1].key
        console.info('fine charge: %s nanoGRAM', (charges.get(finedKey) ?? 0n).toString())
        expect(charges.get(finedKey)).toBeBetween('100', '101')
        expectSettled([fined], requests, rsf, charges)

        const finedRepayments = repayments([fined])
        for (const [index, lent] of round.lent.entries()) {
            const before = unfinedRepayments.get(lent.key)
            const after = finedRepayments.get(lent.key)
            if (before == null || after == null) throw new Error('not settled')
            if (index === 1) {
                // the pool's take and the burn are what they were without the fine, to 1 GRAM
                expect(after.newCoins + after.fee - before.newCoins - before.fee).toBeBetween('-1', '1')
                expect(after.burn - before.burn).toBeBetween('-1', '1')
                // the borrower pays the fine: the 101 GRAM its reward fell short by, less the answers' gas difference
                expect(before.loanResult - after.loanResult).toBeBetween('100.99', '101.01')
                // the live code would have shared it: the pool's take about 97% lower
                const live = liveSettlement(must(requests.get(lent.key)), after.incoming, rsf)
                expect(before.newCoins - live.newCoins).toBeBetween('90', '101')
            } else {
                // the unfined loans settle exactly as the live code settles them, unchanged by the fined one
                expect(after).toEqual(before)
            }
        }

        accumulateFees(fined.transactions)
    })

    it('should not charge loans whose yields differ by up to 0.4 GRAM per 1M', async () => {
        const round = await threeLoans()
        const requests = await requestsOf(round)
        await setElector(
            round,
            await creditsFor(round, (index, request) => (stakeBase(request) * BigInt(index) * 2n) / 10n / 1000000n),
        )
        const result = await treasury.sendFinishParticipation({ roundSince: round.roundSince })
        expectTreasuryClean(result)
        const rsf = recoverStakeFee([result])
        const charges = await fineCharges(requests, answersIn([result]), rsf)
        expect([...charges.values()]).toEqual([0n, 0n, 0n])
        expectSettled([result], requests, rsf)
    })

    it('should not charge loans of 850k and 3.15M stake in one round', async () => {
        // a minimum loan of 700,000, written into the config directly (set_loan_limits keeps its own window)
        const limits = await treasury.getTreasuryState()
        limits.minRequestStake = 700000n
        await blockchain.setShardAccount(
            treasury.address,
            createShardAccount({
                workchain: 0,
                address: treasury.address,
                code: treasuryCode,
                data: treasuryConfigToCell(limits),
                balance: await treasury.getBalance(),
            }),
        )
        // config 17: min_stake 300,000, max_stake 10,000,000 and a factor of 4.5, so the ceiling is 3,150,000
        setConfig(
            blockchain,
            17n,
            beginCell()
                .storeCoins(toNano('300000'))
                .storeCoins(toNano('10000000'))
                .storeCoins(toNano('75000000'))
                .storeUint(294912, 32)
                .endCell(),
        )
        const round = await stageRound(
            [
                { loanAmount: '700000', collateral: '150000', seatFee: '5', maxStake: '850000' },
                { loanAmount: '3000000', collateral: '150000', seatFee: '6', maxStake: '3150000' },
            ],
            '3700000',
        )
        expect(round.lent).toHaveLength(2)
        await validate(round)
        const requests = await requestsOf(round)
        const bases = [...requests.values()].map(stakeBase).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
        // the collateral sent, less the request's gas
        expect(bases[0]).toBeBetween('849980', '850000')
        expect(bases[1]).toBeBetween('3149980', '3150000')
        // the smaller loan earns 0.4 GRAM per 1M less than the larger
        await setElector(
            round,
            await creditsFor(round, (index, request) =>
                stakeBase(request) < toNano('1000000') ? -(stakeBase(request) * 4n) / 10n / 1000000n : 0n,
            ),
        )
        const result = await treasury.sendFinishParticipation({ roundSince: round.roundSince })
        expectTreasuryClean(result)
        const rsf = recoverStakeFee([result])
        const charges = await fineCharges(requests, answersIn([result]), rsf)
        expect([...charges.values()]).toEqual([0n, 0n])
        expectSettled([result], requests, rsf)
    })

    it('should keep the charges where coins are sent to a loan or attached to a pull', async () => {
        // loan 0 and loan 1 are elected, loan 2 is not (its credit is its stake). Coins are sent to loans 0 and 2,
        // and loan 1 is pulled by hand with 5 GRAM attached.
        const donor = await blockchain.treasury('donor')
        const donate = async (loan: Address) => {
            await donor.send({ to: loan, value: toNano('10000'), bounce: false })
        }
        const results: SendMessageResult[] = []
        const run = async (withCoins: boolean) => {
            const round = await stageRound(threeBids, '1000000', {
                beforeStake: async (loans) => {
                    if (withCoins) {
                        await donate(loans[0])
                        await donate(loans[2])
                    }
                },
            })
            expect(round.lent).toHaveLength(3)
            await validate(round)
            if (withCoins) {
                await donate(round.lent[0].loan)
                await donate(round.lent[2].loan)
            }
            const requests = await requestsOf(round)
            const credits = await creditsFor(round, (index, request) =>
                index === 1 ? null : index === 2 ? -(stakeBase(request) * yieldPerMillion) / 1000000n : 0n,
            )
            await setElector(round, credits)

            // the finish, one transaction at a time, with coins sent to loans 0 and 2 once their
            // proxy_recover_stake has gone out and before the elector's answer reaches them
            const finish = external({
                to: treasury.address,
                body: beginCell()
                    .storeUint(op.finishParticipation, 32)
                    .storeUint(0, 64)
                    .storeUint(round.roundSince, 32)
                    .endCell(),
            })
            const transactions: BlockchainTransaction[] = []
            const pending = new Set(withCoins ? [round.lent[0].loan, round.lent[2].loan] : [])
            for await (const tx of await blockchain.sendMessageIter(finish, { allowParallel: true })) {
                transactions.push(tx)
                if (tx.inMessage?.info.type === 'internal' && bodyOp(op.proxyRecoverStake)(tx.inMessage.body)) {
                    const loan = tx.inMessage.info.dest
                    for (const target of pending) {
                        if (target.equals(loan)) {
                            pending.delete(target)
                            await donate(target)
                        }
                    }
                }
            }
            expect(pending.size).toBe(0)
            const first = { transactions, externals: transactions.flatMap((tx) => tx.externals), events: [] }
            // loan 1 had no credit yet: put back. Now it has, and the governor pulls it with 5 GRAM attached (in a
            // recovering round only the governor may pull).
            const participation = await treasury.getParticipation(round.roundSince)
            expect(participation.staked?.keys()).toEqual([round.lent[1].key])
            credits.set(round.lent[1].loan, creditOf(must(requests.get(round.lent[1].key))))
            await setElector(round, new Map([[round.lent[1].loan, credits.get(round.lent[1].loan) ?? 0n]]))
            passRoundVset()
            const pull = await treasury.sendSendMessageToLoan(governor.getSender(), {
                value: withCoins ? toNano('5') : toNano('1'),
                borrower: round.lent[1].borrower,
                roundSince: round.roundSince,
                message: beginCell().storeUint(op.proxyRecoverStake, 32).storeUint(0, 64).endCell(),
            })
            expect(sent(pull, op.settleParkedLoans)).toHaveLength(1)
            results.push(first, pull)
            return { round, requests, answers: answersIn([first, pull]), rsf: recoverStakeFee([first]) }
        }

        const snapshot = blockchain.snapshot()
        const plain = await run(false)
        const plainResults = results.splice(0)
        await blockchain.loadFrom(snapshot)
        const withCoins = await run(true)

        // the elector values are the same: coins sent to a loan, or attached to a pull, are not in them. Two runs
        // read different clocks, so they may differ by a nanoGRAM or so of fees (seen: 1)
        const near = (a: bigint | undefined, b: bigint | undefined) => {
            const diff = (a ?? 0n) - (b ?? 0n)
            expect(diff < 0n ? -diff : diff).toBeLessThanOrEqual(1000n)
        }
        for (const index of [0, 1, 2]) {
            const key = plain.round.lent[index].key
            near(withCoins.answers.get(key)?.electorValue, plain.answers.get(key)?.electorValue)
        }
        const plainCharges = await fineCharges(plain.requests, plain.answers, plain.rsf)
        const charges = await fineCharges(withCoins.requests, withCoins.answers, withCoins.rsf)
        for (const [key, charge] of plainCharges) near(charges.get(key), charge)
        // loan 2 is not elected, with or without the coins
        const unelected = withCoins.answers.get(withCoins.round.lent[2].key)
        expect(
            (unelected?.electorValue ?? 0n) - stakeBase(must(withCoins.requests.get(withCoins.round.lent[2].key))),
        ).toBeLessThan(toNano('1'))
        expectSettled(plainResults, plain.requests, plain.rsf, plainCharges)
        expectSettled(results, withCoins.requests, withCoins.rsf, charges)
        // the coins sent to loan 0 reached the treasury in its reward, and the pool takes its share as the live
        // code would: about 97% of 30000
        const before = repayments(plainResults).get(plain.round.lent[0].key)
        const after = repayments(results).get(withCoins.round.lent[0].key)
        expect(after?.incoming).toBeDefined()
        expect((after?.incoming ?? 0n) - (before?.incoming ?? 0n)).toBeBetween('29999', '30000')
        expect(
            (after?.newCoins ?? 0n) + (after?.fee ?? 0n) - (before?.newCoins ?? 0n) - (before?.fee ?? 0n),
        ).toBeBetween('29100', '29200')
    })

    it('should settle a round of the older loan code with no charge, through the batch', async () => {
        await deployTreasury(oldLoanCode)
        const round = await threeLoans()
        const requests = await requestsOf(round)
        await setElector(round, await creditsFor(round, (index) => (index === 1 ? -toNano('101') : 0n)))
        const result = await treasury.sendFinishParticipation({ roundSince: round.roundSince })
        expectTreasuryClean(result)
        expect(sent(result, op.settleParkedLoans)).toHaveLength(1)
        const answers = answersIn([result])
        for (const answer of answers.values()) {
            expect(answer.electorValue).toBeUndefined() // the older code reports none
        }
        // every loan, the fined one included, settles as the live code settles it
        expectSettled([result], requests, recoverStakeFee([result]))
        expect((await treasury.getTreasuryState()).participations.size).toBe(0)
    })

    it('should settle an unelected loan, a negative reward and a given-up loss like the live code', async () => {
        const round = await stageRound(
            [...threeBids, { loanAmount: '300000', collateral: '200', seatFee: '8' }],
            '1300000',
        )
        expect(round.lent).toHaveLength(4)
        await validate(round)
        const requests = await requestsOf(round)
        // loan 0 elected (the reference), loan 1 unelected (its stake back), loan 2 a negative reward (150 GRAM
        // short of its stake), loan 3 no credit
        const credits = await creditsFor(round, (index, request) => {
            const reward = (stakeBase(request) * yieldPerMillion) / 1000000n
            return index === 0 ? 0n : index === 1 ? -reward : index === 2 ? -reward - toNano('150') : null
        })
        await setElector(round, credits)
        const finish = await treasury.sendFinishParticipation({ roundSince: round.roundSince })
        expect(logs(finish, repaymentTopic)).toHaveLength(0) // parked, loan 3 put back
        const given = await treasury.sendSettleLostLoans(governor.getSender(), {
            value: '1',
            roundSince: round.roundSince,
        })
        expectTreasuryClean(given)
        expect(sent(given, op.settleParkedLoans)).toHaveLength(1)
        const rsf = recoverStakeFee([given])
        const answers = answersIn([finish, given])
        const charges = await fineCharges(requests, answers, rsf)
        expect([...charges.values()]).toEqual([0n, 0n, 0n, 0n])
        expectSettled([finish, given], requests, rsf)
        // loan 1 came back with little more than its stake; loan 3 is a loss, booked in deficit
        const unelected = repayments([given]).get(round.lent[1].key)
        expect((unelected?.incoming ?? 0n) - stakeBase(must(requests.get(round.lent[1].key)))).toBeBetween('0', '2')
        const lossRequest = must(requests.get(round.lent[3].key))
        const loss = liveSettlement(lossRequest, answers.get(round.lent[3].key)?.incoming ?? 0n, rsf)
        expect(loss.shortfall).toBeGreaterThan(0n)
        expect(logs(given, deficitTopic)).toHaveLength(1)
        expect((await treasury.getTreasuryState()).deficit).toBe(loss.shortfall)
    })

    it('should settle a round of one loan as the live code does, fined or not', async () => {
        const round = await stageRound([threeBids[0]], '400000')
        expect(round.lent).toHaveLength(1)
        await validate(round)
        const requests = await requestsOf(round)
        await setElector(round, await creditsFor(round, () => -toNano('101')))
        const result = await treasury.sendFinishParticipation({ roundSince: round.roundSince })
        expectTreasuryClean(result)
        expect(sent(result, op.settleParkedLoans)).toHaveLength(1)
        expectSettled([result], requests, recoverStakeFee([result]))
    })

    it('should settle a round whose loans are all fined alike as the live code does', async () => {
        const round = await threeLoans()
        const requests = await requestsOf(round)
        // the same yield, all fined in proportion to the stake
        await setElector(round, await creditsFor(round, (index, request) => -(stakeBase(request) * 101n) / 300000n))
        const result = await treasury.sendFinishParticipation({ roundSince: round.roundSince })
        expectTreasuryClean(result)
        const rsf = recoverStakeFee([result])
        expect([...(await fineCharges(requests, answersIn([result]), rsf)).values()]).toEqual([0n, 0n, 0n])
        expectSettled([result], requests, rsf)
    })

    // -----------------------------------------------------------------------------------------------
    // Who pays the pool floor (docs/specs/2026-12-16-recovery-retry-and-governance-guards.md, Decision 9): the
    // floor is waived only for a fully charged answer of the batch.
    // -----------------------------------------------------------------------------------------------

    // Credits that give every loan the same elector reward, in GRAM, whatever its stake.
    const rewarding = (gram: string) => (_index: number, request: Request) =>
        toNano(gram) - (stakeBase(request) * yieldPerMillion) / 1000000n

    // The pool's take of both measured rates, as a settlement moves them.
    async function measuredRates() {
        const state = await treasury.getTreasuryState()
        return [state.lastMeasuredRate, state.previousMeasuredRate]
    }

    async function seedRates(rate: bigint) {
        const result = await treasury.sendSetDepositPricing(governor.getSender(), {
            value: '1',
            rates: { lastMeasuredRate: rate, previousMeasuredRate: rate },
        })
        expect(result.transactions).toHaveTransaction({ to: treasury.address, success: true })
    }

    it('should bound a fully charged loan below its floor at nine tenths, and lower the rate by a tenth', async () => {
        const seeded = measuredRatesForFloor(200000n).lastMeasuredRate
        const round = await threeLoans()
        const requests = await requestsOf(round)
        // every loan earns 30 GRAM, under its 60 GRAM floor, and the same per GRAM of stake: no gap
        await setElector(round, await creditsFor(round, rewarding('30')))
        const result = await treasury.sendFinishParticipation({ roundSince: round.roundSince })
        expectTreasuryClean(result)
        const rsf = recoverStakeFee([result])
        const answers = answersIn([result])
        const { charges, waived } = await fineModel(requests, answers, rsf)
        expect(waived.size).toBe(3)
        expect([...charges.values()]).toEqual([0n, 0n, 0n])
        expectSettled([result], requests, rsf, charges, waived)
        for (const [key, repayment] of repayments([result])) {
            const request = must(requests.get(key))
            // the share of the reward (~29 GRAM) is under nine tenths of the floor, which is what the pool takes
            expect(repayment.newCoins + repayment.fee).toEqual((request.minPayment * 9n + 9n) / 10n)
        }
        // each loan was measured, and the rate falls by the most a settlement allows: a tenth
        const [last, previous] = await measuredRates()
        expect(previous).toEqual(seeded)
        expect(last).toEqual((seeded * 9n + 9n) / 10n)
        expect(last).toEqual(expectedMeasuredRate(requests, answers, rsf, waived, seeded).rate)
        accumulateFees(result.transactions)
    })

    it('should keep the floor of an elected loan more than one fine short, and not measure it', async () => {
        await seedRates(450000n) // a floor of about 131 GRAM on 300,000
        const bids = threeBids.map((bid) => ({ ...bid, collateral: '400' }))
        const round = await stageRound(bids, '1000000')
        expect(round.lent).toHaveLength(3)
        await validate(round)
        const requests = await requestsOf(round)
        const floor = must(requests.get(round.lent[1].key)).minPayment
        expect(floor).toBeBetween('130', '132')
        // loans 0 and 2 earn 150 GRAM, loan 1 is elected but earns 5: its gap passes one fine (101 GRAM)
        await setElector(
            round,
            await creditsFor(round, (index, request) => rewarding(index === 1 ? '5' : '150')(index, request)),
        )
        const result = await treasury.sendFinishParticipation({ roundSince: round.roundSince })
        expectTreasuryClean(result)
        const rsf = recoverStakeFee([result])
        const { charges, waived } = await fineModel(requests, answersIn([result]), rsf)
        const shortKey = round.lent[1].key
        expect(waived.has(shortKey)).toBe(false)
        expect(charges.get(shortKey)).toBeBetween('100', '101')
        expectSettled([result], requests, rsf, charges, waived)
        const booked = repayments([result])
        const short = must(booked.get(shortKey))
        // 5 + 101 GRAM of charged reward gives the pool about 103, so the 131 GRAM floor is what it takes
        expect(short.newCoins + short.fee).toEqual(floor)
        // only the two others were measured: the new rate is theirs alone
        let gain = 0n
        let weighted = 0n
        for (const [key, repayment] of booked) {
            if (key === shortKey) continue
            const request = must(requests.get(key))
            gain += repayment.newCoins
            weighted += ((request.loanAmount + request.accrueAmount) * (65535n - request.borrowerRewardShare)) / 65535n
        }
        const measured =
            (gain * 1000000000n * 65535n + weighted * (65535n - governanceFee) - 1n) /
            (weighted * (65535n - governanceFee))
        const [last, previous] = await measuredRates()
        expect(last).toEqual(measured)
        expect(previous).toEqual(450000n)
        accumulateFees(result.transactions)
    })

    it('should price a round with no measured history at 0, and settle it without a throw', async () => {
        await seedRates(0n)
        const round = await threeLoans()
        const requests = await requestsOf(round)
        for (const request of requests.values()) expect(request.minPayment).toEqual(0n)
        expect((await treasury.getParticipation(round.roundSince)).rateP ?? 0n).toEqual(0n)
        expect((await treasury.getTreasuryState()).poolFloorRate).toEqual(0n)
        await setElector(round, await creditsFor(round, rewarding('30')))
        const result = await treasury.sendFinishParticipation({ roundSince: round.roundSince })
        expectTreasuryClean(result)
        const rsf = recoverStakeFee([result])
        const { charges, waived } = await fineModel(requests, answersIn([result]), rsf)
        expectSettled([result], requests, rsf, charges, waived)
        // with no history there is no cap: the first measured rate is the round's own
        const [last, previous] = await measuredRates()
        expect(previous).toEqual(0n)
        expect(last).toBeGreaterThan(0n)
        accumulateFees(result.transactions)
    })

    it('should keep the floor of a governor pull in held, which settles at once', async () => {
        const round = await threeLoans()
        const requests = await requestsOf(round)
        // 30 GRAM of reward, under the 60 GRAM floor, which a fully charged batch answer would not pay
        await setElector(round, await creditsFor(round, rewarding('30')))
        const held = blockchain.snapshot()
        const rsf = recoverStakeFee([await treasury.sendFinishParticipation({ roundSince: round.roundSince })])
        await blockchain.loadFrom(held)
        passRoundVset()
        const results: SendMessageResult[] = []
        for (const lent of round.lent) {
            results.push(
                await treasury.sendSendMessageToLoan(governor.getSender(), {
                    value: '1',
                    borrower: lent.borrower,
                    roundSince: round.roundSince,
                    message: beginCell().storeUint(op.proxyRecoverStake, 32).storeUint(0, 64).endCell(),
                }),
            )
        }
        expectSettled(results, requests, rsf)
        for (const [key, repayment] of repayments(results)) {
            expect(repayment.newCoins + repayment.fee).toEqual(must(requests.get(key)).minPayment)
        }
    })

    // The measured rate the model expects after a round: only a waived answer whose take passes 1 GRAM is
    // measured, weighted as the contract does, capped at a quarter above and a tenth below the base.
    function expectedMeasuredRate(
        requests: Map<bigint, Request>,
        answers: Map<bigint, Answer>,
        rsf: bigint,
        waived: Set<bigint>,
        base: bigint,
    ): { rate: bigint; measuredKeys: bigint[] } {
        let gain = 0n
        let weighted = 0n
        const measuredKeys: bigint[] = []
        for (const [key, request] of requests) {
            if (!waived.has(key)) continue
            const answer = must(answers.get(key))
            const settlement = liveSettlement(request, answer.incoming, rsf, 0n, true)
            if (settlement.newCoins + settlement.fee <= toNano('1')) continue
            const treasuryShare = 65535n - request.borrowerRewardShare
            gain += settlement.newCoins
            weighted += ((request.loanAmount + request.accrueAmount) * treasuryShare) / 65535n
            measuredKeys.push(key)
        }
        if (weighted === 0n) return { rate: base, measuredKeys }
        const denominator = weighted * (65535n - governanceFee)
        const uncapped = (gain * 1000000000n * 65535n + denominator - 1n) / denominator
        const lowest = base === 0n ? 0n : (base * 9n + 9n) / 10n
        const highest = base === 0n ? uncapped : (base * 5n + 3n) / 4n
        return { rate: max(lowest, min(uncapped, highest)), measuredKeys }
    }

    // A floor of about 615 GRAM per 1M lent: 184.5 GRAM on a 300,000 loan.
    const seededFloorRate = () => measuredRatesForFloor(615000n).lastMeasuredRate
    // the collateral covers that floor with the request's gas and the loan's own reserve
    const richBids = threeBids.map((bid) => ({ ...bid, collateral: '400' }))

    it('should make an unelected loan pay exactly its floor and leave it out of the measured rate', async () => {
        await seedRates(seededFloorRate())
        const round = await stageRound([richBids[0], richBids[1]], '700000')
        expect(round.lent).toHaveLength(2)
        await validate(round)
        const requests = await requestsOf(round)
        const floor = must(requests.get(round.lent[1].key)).minPayment
        expect(floor).toBeBetween('184.5', '184.51')
        // loan 0 elected (a reward of 630 per 1M), loan 1 unelected (its stake back)
        await setElector(
            round,
            await creditsFor(round, (index, request) =>
                index === 1 ? -(stakeBase(request) * yieldPerMillion) / 1000000n : 0n,
            ),
        )
        const result = await treasury.sendFinishParticipation({ roundSince: round.roundSince })
        expectTreasuryClean(result)
        expect(sent(result, op.settleParkedLoans)).toHaveLength(1)
        const rsf = recoverStakeFee([result])
        const answers = answersIn([result])
        const { charges, waived } = await fineModel(requests, answers, rsf)
        expect(waived.has(round.lent[1].key)).toBe(false)
        expectSettled([result], requests, rsf, charges, waived)
        const unelected = must(repayments([result]).get(round.lent[1].key))
        expect(unelected.newCoins + unelected.fee).toEqual(floor)
        const expected = expectedMeasuredRate(requests, answers, rsf, waived, seededFloorRate())
        expect(expected.measuredKeys).toEqual([round.lent[0].key])
        const [last, previous] = await measuredRates()
        expect(last).toEqual(expected.rate)
        expect(previous).toEqual(seededFloorRate())
        accumulateFees(result.transactions)
    })

    it('should charge the floor to a stake the elector sends straight back, at once', async () => {
        await seedRates(seededFloorRate())
        const round = await stageRound(richBids, '1000000', { instantRejection: true })
        const result = round.participate
        expect(sent(result, op.settleParkedLoans)).toHaveLength(0)
        expect(logs(result, repaymentTopic)).toHaveLength(3)
        // the floor on 300,000 at the seeded rate and the reward share: ceil(rate * loan * (65535 - share) / ...)
        const rate = seededFloorRate()
        const floorRate = (rate * (65535n - 1799n) + 65534n) / 65535n
        const floor = (floorRate * toNano('300000') + 999999999n) / 1000000000n
        for (const repayment of repayments([result]).values()) {
            expect(repayment.newCoins + repayment.fee).toEqual(floor)
        }
        const [last, previous] = await measuredRates()
        expect([last, previous]).toEqual([seededFloorRate(), seededFloorRate()])
    })

    it('should settle an older-code round by the live formula, floor and measured test included', async () => {
        await deployTreasury(oldLoanCode)
        await seedRates(seededFloorRate())
        const round = await stageRound(richBids, '1000000')
        expect(round.lent).toHaveLength(3)
        await validate(round)
        const requests = await requestsOf(round)
        // loan 0 earns 630 per 1M (its share is over the 184.5 floor), loan 1 earns 10 GRAM (the floor), loan 2 is
        // unelected
        await setElector(
            round,
            await creditsFor(round, (index, request) =>
                index === 0
                    ? 0n
                    : index === 1
                      ? rewarding('10')(index, request)
                      : -(stakeBase(request) * yieldPerMillion) / 1000000n,
            ),
        )
        const result = await treasury.sendFinishParticipation({ roundSince: round.roundSince })
        expectTreasuryClean(result)
        expect(sent(result, op.settleParkedLoans)).toHaveLength(1)
        const rsf = recoverStakeFee([result])
        const answers = answersIn([result])
        for (const answer of answers.values()) expect(answer.electorValue).toBeUndefined()
        // no charge and no waiver: exactly the live code's formula with each request's stored min_payment
        expectSettled([result], requests, rsf)
        // a loan of the older code is never measured, whatever it paid, so the rates stay where they were
        const expected = expectedMeasuredRate(requests, answers, rsf, new Set(), seededFloorRate())
        expect(expected.measuredKeys).toEqual([])
        const booked = repayments([result])
        for (const [index, lent] of round.lent.entries()) {
            const repayment = must(booked.get(lent.key))
            if (index > 0) expect(repayment.newCoins + repayment.fee).toEqual(must(requests.get(lent.key)).minPayment)
        }
        expect(await measuredRates()).toEqual([seededFloorRate(), seededFloorRate()])
        accumulateFees(result.transactions)
    })

    it('should not measure an unelected loan on a gift, small or large, and charge it at least the floor', async () => {
        const donor = await blockchain.treasury('donor', { balance: toNano('100000') })
        const run = async (gift: bigint) => {
            await seedRates(seededFloorRate())
            const round = await stageRound([richBids[0], richBids[1]], '700000')
            await validate(round)
            const requests = await requestsOf(round)
            const floor = must(requests.get(round.lent[1].key)).minPayment
            await donor.send({ to: round.lent[1].loan, value: gift, bounce: false })
            await setElector(
                round,
                await creditsFor(round, (index, request) =>
                    index === 1 ? -(stakeBase(request) * yieldPerMillion) / 1000000n : 0n,
                ),
            )
            const result = await treasury.sendFinishParticipation({ roundSince: round.roundSince })
            expectTreasuryClean(result)
            const rsf = recoverStakeFee([result])
            const answers = answersIn([result])
            const { charges, waived } = await fineModel(requests, answers, rsf)
            expectSettled([result], requests, rsf, charges, waived)
            const expected = expectedMeasuredRate(requests, answers, rsf, waived, seededFloorRate())
            const [last] = await measuredRates()
            expect(last).toEqual(expected.rate)
            const paid = must(repayments([result]).get(round.lent[1].key))
            return { measuredKeys: expected.measuredKeys, paid: paid.newCoins + paid.fee, floor, round }
        }
        const snapshot = blockchain.snapshot()
        // 100 GRAM: a share of ~97 GRAM, under the floor of 184.5: paid the floor, not measured
        const small = await run(toNano('100'))
        expect(small.measuredKeys).toEqual([small.round.lent[0].key])
        expect(small.paid).toEqual(small.floor)
        await blockchain.loadFrom(snapshot)
        // 400 GRAM: a share of ~389 GRAM over the floor: it pays its share, above the floor, and is still not
        // measured, so the gift does not move the rates
        const large = await run(toNano('400'))
        expect(large.measuredKeys).toEqual([large.round.lent[0].key])
        expect(large.paid).toBeGreaterThan(large.floor)
    })

    // The reward the elector pays every loan, in GRAM, less `fines` network fines of 101 GRAM each.
    const rewardingLessFines = (gram: string, fines: bigint) => (index: number, request: Request) =>
        rewarding(gram)(index, request) - fines * toNano('101')

    it.each([1n, 3n])(
        'should bound a lone fined loan, with %s fine(s), at nine tenths of its floor and keep the rate within a tenth',
        async (fines) => {
            await seedRates(seededFloorRate())
            // the honest reward is 330 GRAM on a floor of 184.5: three fines leave 27, one leaves 229
            const round = await stageRound([richBids[0]], '400000')
            expect(round.lent).toHaveLength(1)
            await validate(round)
            const requests = await requestsOf(round)
            const floor = must(requests.get(round.lent[0].key)).minPayment
            await setElector(round, await creditsFor(round, rewardingLessFines('330', fines)))
            const result = await treasury.sendFinishParticipation({ roundSince: round.roundSince })
            expectTreasuryClean(result)
            const rsf = recoverStakeFee([result])
            const answers = answersIn([result])
            const { charges, waived } = await fineModel(requests, answers, rsf)
            expect(waived.has(round.lent[0].key)).toBe(true) // the loan is the reference: no gap
            expectSettled([result], requests, rsf, charges, waived)
            const paid = must(repayments([result]).get(round.lent[0].key))
            const answer = must(answers.get(round.lent[0].key))
            const reward = answer.incoming - stakeBase(must(requests.get(round.lent[0].key))) - rsf
            const share = (reward * (65535n - 1799n)) / 65535n
            // the pool takes the larger of its share and nine tenths of the floor
            expect(paid.newCoins + paid.fee).toEqual(max(share, (floor * 9n + 9n) / 10n))
            if (fines === 3n) expect(paid.newCoins + paid.fee).toEqual((floor * 9n + 9n) / 10n)
            const base = seededFloorRate()
            const [last, previous] = await measuredRates()
            expect(previous).toEqual(base)
            expect(last).toBeGreaterThanOrEqual((base * 9n + 9n) / 10n)
            expect(last).toEqual(expectedMeasuredRate(requests, answers, rsf, waived, base).rate)
            accumulateFees(result.transactions)
        },
    )

    it('should not measure an unelected loan with a top-up and a gift just past its floor', async () => {
        await seedRates(seededFloorRate())
        const donor = await blockchain.treasury('donor', { balance: toNano('100000') })
        const round = await stageRound([richBids[0]], '1000000')
        await validate(round)
        const requests = await requestsOf(round)
        const request = must(requests.get(round.lent[0].key))
        expect(request.accrueAmount).toBeGreaterThan(0n)
        // the gift lifts the loan's share just past its floor: (floor / 0.9725) + 1 GRAM of reward
        const gift = (request.minPayment * 65535n) / (65535n - 1799n) + toNano('3')
        await donor.send({ to: round.lent[0].loan, value: gift, bounce: false })
        await setElector(
            round,
            await creditsFor(round, (index, loanRequest) => -(stakeBase(loanRequest) * yieldPerMillion) / 1000000n),
        )
        const result = await treasury.sendFinishParticipation({ roundSince: round.roundSince })
        expectTreasuryClean(result)
        const rsf = recoverStakeFee([result])
        const { charges, waived } = await fineModel(requests, answersIn([result]), rsf)
        expect(waived.size).toBe(0)
        expectSettled([result], requests, rsf, charges, waived)
        const paid = must(repayments([result]).get(round.lent[0].key))
        expect(paid.newCoins + paid.fee).toBeGreaterThanOrEqual(request.minPayment)
        expect(await measuredRates()).toEqual([seededFloorRate(), seededFloorRate()])
        accumulateFees(result.transactions)
    })

    it('should lower the rate by at most a tenth when a top-up halves what a loan pays per GRAM lent', async () => {
        await seedRates(seededFloorRate())
        // a 300,000 loan with a top-up of 300,000: it lends twice as much, and the floor does not grow with it
        const round = await stageRound([richBids[0]], '1000000')
        await validate(round)
        const requests = await requestsOf(round)
        expect(must(requests.get(round.lent[0].key)).accrueAmount).toBeGreaterThan(toNano('250000'))
        await setElector(round, await creditsFor(round, rewarding('5')))
        const result = await treasury.sendFinishParticipation({ roundSince: round.roundSince })
        expectTreasuryClean(result)
        const rsf = recoverStakeFee([result])
        const answers = answersIn([result])
        const { waived } = await fineModel(requests, answers, rsf)
        expect(waived.size).toBe(1)
        const base = seededFloorRate()
        // measured as is, the rate would be about half of the base; it is written at nine tenths
        const [last, previous] = await measuredRates()
        expect(previous).toEqual(base)
        expect(last).toEqual((base * 9n + 9n) / 10n)
        expect(last).toEqual(expectedMeasuredRate(requests, answers, rsf, waived, base).rate)
        accumulateFees(result.transactions)
    })

    it('should raise the rate by at most a quarter when every loan pays far above the norm', async () => {
        const base = measuredRatesForFloor(200000n).lastMeasuredRate
        const round = await threeLoans()
        const requests = await requestsOf(round)
        await setElector(round, await creditsFor(round, rewarding('600')))
        const result = await treasury.sendFinishParticipation({ roundSince: round.roundSince })
        expectTreasuryClean(result)
        const rsf = recoverStakeFee([result])
        const answers = answersIn([result])
        const { waived } = await fineModel(requests, answers, rsf)
        expect(waived.size).toBe(3)
        const [last, previous] = await measuredRates()
        expect(previous).toEqual(base)
        expect(last).toEqual((base * 5n + 3n) / 4n)
        expect(last).toEqual(expectedMeasuredRate(requests, answers, rsf, waived, base).rate)
        accumulateFees(result.transactions)
    })

    it('should store a min_payment equal to ceil(index 34 x loan / 1e9) for every loan size', async () => {
        const seeded = await treasury.sendSetDepositPricing(governor.getSender(), {
            value: '1',
            rates: { lastMeasuredRate: 628060n, previousMeasuredRate: 632675n },
        })
        expect(seeded.transactions).toHaveTransaction({ to: treasury.address, success: true })
        const sizes = ['300000.000000001', '412345.678901234', '777777.123456789']
        const round = await stageRound(
            sizes.map((loanAmount, index) => ({ loanAmount, collateral: '600', seatFee: String(5 + index) })),
            '2000000',
        )
        expect(round.lent).toHaveLength(3)
        const floorRate = (await treasury.getTreasuryState()).poolFloorRate ?? 0n
        expect(floorRate).toEqual((632675n * (65535n - 1799n) + 65534n) / 65535n)
        const requests = await requestsOf(round)
        for (const request of requests.values()) {
            expect(request.minPayment).toEqual((floorRate * request.loanAmount + 999999999n) / 1000000000n)
        }
    })

    it('should send seat fees in the batch take_profit with no recipient, or to the recipient', async () => {
        const round = await threeLoans()
        const requests = await requestsOf(round)
        await setElector(round, await creditsFor(round, () => 0n))
        const snapshot = blockchain.snapshot()

        // with the recipient: each seat fee goes to it, and take_profit carries the governance fees only
        const withRecipient = await treasury.sendFinishParticipation({ roundSince: round.roundSince })
        expectTreasuryClean(withRecipient)
        const rsf = recoverStakeFee([withRecipient])
        const settled = [...requests].map(([key, request]) => {
            const answer = must(answersIn([withRecipient]).get(key))
            return liveSettlement(request, answer.incoming, rsf)
        })
        const governanceFees = settled.reduce((sum, loan) => sum + loan.fee, 0n)
        const seatFees = settled.reduce((sum, loan) => sum + loan.seat, 0n)
        expect(governanceFees).toBeGreaterThan(0n)
        expect(seatFees).toBeGreaterThan(0n)
        expect(sent(withRecipient, op.takeProfit, governor.address)).toEqual([governanceFees])
        expect(sent(withRecipient, op.takeSeatFee, recipient.address).reduce((sum, fee) => sum + fee, 0n)).toEqual(
            seatFees,
        )

        // without it: nothing goes to a recipient, and take_profit carries the seat fees too
        await blockchain.loadFrom(snapshot)
        const state = await treasury.getTreasuryState()
        state.seatFeeRecipient = null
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
        const surplusBefore = await treasury.getSurplus()
        const without = await treasury.sendFinishParticipation({ roundSince: round.roundSince })
        expectTreasuryClean(without)
        expect(sent(without, op.takeSeatFee)).toHaveLength(0)
        expect(sent(without, op.takeProfit, governor.address)).toEqual([governanceFees + seatFees])
        // the seat fees left the treasury: the surplus rose by less than they are worth
        expect((await treasury.getSurplus()) - surplusBefore).toBeLessThan(seatFees)
    })

    // The deposit price, what distribute could lend, and the surplus, as the treasury computes them.
    async function pool() {
        const state = await treasury.getTreasuryState()
        const balance = await treasury.getBalance()
        const pendingTake = await treasury.getPendingTake()
        const reserved = state.totalTokens > 0n ? (state.totalUnstaking * state.totalCoins) / state.totalTokens : 0n
        return {
            depositRate: state.totalCoins + pendingTake.pendingTake,
            availableNow: balance - toNano('10') - state.totalBorrowersStake - state.totalRequestFees - reserved,
            surplus: await treasury.getSurplus(),
            totalCoins: state.totalCoins,
            totalBorrowersStake: state.totalBorrowersStake,
            totalRequestFees: state.totalRequestFees,
            deficit: state.deficit,
        }
    }

    it('should reserve parked answers and keep the deposit price until the batch', async () => {
        const round = await threeLoans()
        const requests = await requestsOf(round)
        const credits = await creditsFor(round)
        // loan 2 has no credit yet, so loans 0 and 1 park and wait for it
        await setElector(round, new Map([...credits].filter(([loan]) => !loan.equals(round.lent[2].loan))))
        const before = await pool()
        const finish = await treasury.sendFinishParticipation({ roundSince: round.roundSince })
        expectTreasuryClean(finish)
        const parked = await pool()
        const participation = await treasury.getParticipation(round.roundSince)
        expect(parkedAnswers(participation.accrued).keys().sort()).toEqual(
            [round.lent[0].key, round.lent[1].key].sort(),
        )

        let principals = 0n
        for (const lent of round.lent.slice(0, 2)) {
            const request = must(requests.get(lent.key))
            principals += request.loanAmount + request.accrueAmount
            // the parked loan is still shown, in recovering
            const shown = await treasury.getLoanRequest(round.roundSince, lent.borrower)
            expect(shown.found).toBe(true)
            expect(shown.stage).toBe(ParticipationState.Recovering)
            expect(shown.loanAmount).toBe(request.loanAmount)
        }
        // distribute could lend each parked loan's principal again, plus its released request fee less gas
        expect(parked.availableNow - before.availableNow).toBeGreaterThan(principals)
        expect(parked.availableNow - before.availableNow).toBeLessThan(principals + 2n * fees.requestLoanFee)
        // the surplus rises by at most the released request fees, less gas
        expect(parked.surplus - before.surplus).toBeGreaterThan(0n)
        expect(parked.surplus - before.surplus).toBeLessThan(2n * fees.requestLoanFee)
        // the deposit price is unchanged: the pending take stays until the take enters total_coins
        expect(parked.depositRate).toBe(before.depositRate)
        expect(parked.totalCoins).toBe(before.totalCoins)

        await setElector(round, new Map([[round.lent[2].loan, credits.get(round.lent[2].loan) ?? 0n]]))
        const retry = await treasury.sendRetryRecoverStakes(halter.getSender(), {
            value: '1',
            roundSince: round.roundSince,
        })
        expectTreasuryClean(retry)
        const rsf = recoverStakeFee([retry])
        expectSettled([finish, retry], requests, rsf)
        const after = await pool()
        // the live code's values after the same answers: every take in total_coins, the collateral returned, the
        // request fees released, no deficit
        let takes = 0n
        const answers = answersIn([finish, retry])
        for (const [key, request] of requests) {
            takes += liveSettlement(request, answers.get(key)?.incoming ?? 0n, rsf).newCoins
        }
        expect(after.totalCoins).toBe(before.totalCoins + takes)
        expect(after.depositRate).toBe(after.totalCoins) // the round is gone, nothing pending
        expect(after.totalBorrowersStake).toBe(before.totalBorrowersStake)
        expect(after.totalRequestFees).toBe(before.totalRequestFees - 3n * fees.requestLoanFee)
        expect(after.deficit).toBe(0n)
        // the surplus keeps what the live code swept to the governor: the request fees less the gas they paid,
        // and the 1 GRAM attached to the retry
        expect(after.surplus - before.surplus).toBeGreaterThan(toNano('1'))
        expect(after.surplus - before.surplus).toBeLessThan(3n * fees.requestLoanFee + toNano('1'))
        expect(await treasury.getLoanRequest(round.roundSince, round.lent[0].borrower)).toMatchObject({ found: false })
    })

    it('should book nothing for a second answer of a parked borrower, ok or no-credit', async () => {
        const round = await threeLoans()
        const credits = await creditsFor(round)
        await setElector(round, new Map([...credits].filter(([loan]) => !loan.equals(round.lent[2].loan))))
        await treasury.sendFinishParticipation({ roundSince: round.roundSince })
        const stored = await treasuryData()
        for (const [value, ok] of [
            [toNano('1000'), true],
            [toNano('1'), false],
        ] as const) {
            const balance = await treasury.getBalance()
            const result = await treasury.sendMessage(blockchain.sender(round.lent[0].loan), {
                value,
                body: beginCell()
                    .storeUint(op.recoverStakeResult, 32)
                    .storeUint(0, 64)
                    .storeBit(ok)
                    .storeAddress(round.lent[0].borrower)
                    .storeUint(round.roundSince, 32)
                    .storeCoins(value)
                    .endCell(),
            })
            expect(result.transactions).toHaveTransaction({
                from: round.lent[0].loan,
                to: treasury.address,
                success: true,
                outMessagesCount: 0,
            })
            // the stored data, every participation in it, is unchanged
            expect((await treasuryData()).equals(stored)).toBe(true)
            // the coins stay, less the gas
            expect(value - ((await treasury.getBalance()) - balance)).toBeBetween('0', '0.02')
        }
    })

    it('should restore total_recovered and total_borrowers_stake when prices change before the batch', async () => {
        const round = await threeLoans()
        const requests = await requestsOf(round)
        const credits = await creditsFor(round)
        await setElector(round, new Map([...credits].filter(([loan]) => !loan.equals(round.lent[2].loan))))
        const before = await pool()
        const finish = await treasury.sendFinishParticipation({ roundSince: round.roundSince })
        expect((await pool()).totalBorrowersStake).toBeGreaterThan(before.totalBorrowersStake)

        // config 20 and 21 (masterchain and basechain gas prices) doubled between the park and the batch
        const configDict = Dictionary.loadDirect(
            Dictionary.Keys.BigInt(32),
            Dictionary.Values.Cell(),
            blockchain.config,
        )
        for (const id of [20n, 21n]) {
            const s = must(configDict.get(id)).beginParse()
            const flatTag = s.loadUint(8)
            const flatLimit = s.loadUintBig(64)
            const flatPrice = s.loadUintBig(64)
            const tag = s.loadUint(8)
            const gasPrice = s.loadUintBig(64)
            const rest = s.loadBits(s.remainingBits)
            setConfig(
                blockchain,
                id,
                beginCell()
                    .storeUint(flatTag, 8)
                    .storeUint(flatLimit, 64)
                    .storeUint(flatPrice * 2n, 64)
                    .storeUint(tag, 8)
                    .storeUint(gasPrice * 2n, 64)
                    .storeBits(rest)
                    .endCell(),
            )
        }

        await setElector(round, new Map([[round.lent[2].loan, credits.get(round.lent[2].loan) ?? 0n]]))
        const retry = await treasury.sendRetryRecoverStakes(halter.getSender(), {
            value: '10',
            roundSince: round.roundSince,
        })
        expectTreasuryClean(retry)
        const booked = repayments([finish, retry])
        expect(booked.size).toBe(3)
        expect((await pool()).totalBorrowersStake).toBe(before.totalBorrowersStake)
        // log_finish carries the round's total_recovered: the live code's reserve of each loan, its principal and
        // the pool's take
        const finished = logs(retry, finishTopic)
        expect(finished).toHaveLength(1)
        const s = finished[0].beginParse()
        s.loadUint(32)
        s.loadCoins() // total_staked
        let reserves = 0n
        for (const [key, request] of requests) {
            reserves += request.loanAmount + request.accrueAmount + (booked.get(key)?.newCoins ?? 0n)
        }
        expect(s.loadCoins()).toBe(reserves)
    })

    // The finish of a round, run one transaction at a time until the transaction that sends the first
    // settle_parked_loans; the iterator is returned with that message still queued.
    async function finishUntilBatch(round: Round) {
        const finish = external({
            to: treasury.address,
            body: beginCell()
                .storeUint(op.finishParticipation, 32)
                .storeUint(0, 64)
                .storeUint(round.roundSince, 32)
                .endCell(),
        })
        const iterator = await blockchain.sendMessageIter(finish, { allowParallel: true })
        const transactions: BlockchainTransaction[] = []
        for (;;) {
            const next = await iterator.next()
            if (next.done) throw new Error('the batch never started')
            transactions.push(next.value)
            if (next.value.outMessages.values().some((m) => bodyOp(op.settleParkedLoans)(m.body))) break
        }
        const asResult = (txs: BlockchainTransaction[]) =>
            ({
                transactions: txs,
                externals: txs.flatMap((tx) => tx.externals),
                events: [],
            }) as unknown as SendMessageResult
        return { iterator, transactions, asResult }
    }

    it('should settle each loan once when retry_settle_parked is sent while a chain runs and again after', async () => {
        const round = await threeLoans()
        const credits = await creditsFor(round, (index) => (index === 1 ? -toNano('101') : 0n))
        const snapshot = blockchain.snapshot()

        await setElector(round, credits)
        const unbroken = await treasury.sendFinishParticipation({ roundSince: round.roundSince })
        const unbrokenRate = (await treasury.getTreasuryState()).lastMeasuredRate
        const unbrokenRepayments = repayments([unbroken])

        await blockchain.loadFrom(snapshot)
        await setElector(round, credits)
        const rateBefore = (await treasury.getTreasuryState()).lastMeasuredRate
        const { iterator, transactions, asResult } = await finishUntilBatch(round)
        // the chain's first message is queued; a restart now runs its own chain to the end
        const restart = await treasury.sendRetrySettleParked(halter.getSender(), {
            value: '1',
            roundSince: round.roundSince,
        })
        expect(logs(restart, repaymentTopic)).toHaveLength(3)
        expect(sent(restart, op.burnAll)).toHaveLength(1)
        // the original chain's message comes after and does nothing
        const rest: BlockchainTransaction[] = []
        for (;;) {
            const next = await iterator.next()
            if (next.done) break
            rest.push(next.value)
        }
        const stale = rest.find((tx) => tx.inMessage != null && bodyOp(op.settleParkedLoans)(tx.inMessage.body))
        expect(
            stale?.description.type === 'generic' && stale.description.computePhase.type === 'vm'
                ? stale.description.computePhase.exitCode
                : undefined,
        ).toBe(err.unableToParticipate)
        expect(asResult(rest).externals).toHaveLength(0)
        // and a second restart after the batch is refused
        const again = await treasury.sendRetrySettleParked(governor.getSender(), {
            value: '1',
            roundSince: round.roundSince,
        })
        expect(again.transactions).toHaveTransaction({
            to: treasury.address,
            body: bodyOp(op.retrySettleParked),
            success: false,
        })

        const all = [asResult(transactions), restart, asResult(rest), again]
        expect(repayments(all)).toEqual(unbrokenRepayments)
        expect(all.flatMap((r) => sent(r, op.burnAll))).toHaveLength(1)
        // settle_measured_rates ran once: the measured rate moved as in the unbroken batch
        const rateAfter = (await treasury.getTreasuryState()).lastMeasuredRate
        expect(rateAfter).not.toBe(rateBefore)
        expect(rateAfter).toBe(unbrokenRate)
    })

    it('should charge the same after a restart, and let only the halter and the governor restart', async () => {
        const round = await threeLoans()
        const requests = await requestsOf(round)
        const credits = await creditsFor(round, (index) => (index === 1 ? -toNano('101') : 0n))
        const snapshot = blockchain.snapshot()

        await setElector(round, credits)
        const unbroken = await treasury.sendFinishParticipation({ roundSince: round.roundSince })
        const unbrokenRepayments = repayments([unbroken])

        await blockchain.loadFrom(snapshot)
        await setElector(round, credits)
        // the chain stops: its first message is never delivered
        const { transactions, asResult } = await finishUntilBatch(round)
        const stopped = await treasury.getParticipation(round.roundSince)
        expect(stopped.state).toBe(ParticipationState.Recovering)
        expect(parkedAnswers(stopped.accrued).size).toBe(3)
        expect(stopped.size).toBe(0n)

        const someone = await blockchain.treasury('someone')
        const refused = await treasury.sendRetrySettleParked(someone.getSender(), {
            value: '1',
            roundSince: round.roundSince,
        })
        expect(refused.transactions).toHaveTransaction({
            to: treasury.address,
            body: bodyOp(op.retrySettleParked),
            success: false,
            exitCode: err.accessDenied,
        })
        // nobody but the treasury itself may send a chain message
        const forged = await treasury.sendMessage(someone.getSender(), {
            value: toNano('1'),
            body: beginCell()
                .storeUint(op.settleParkedLoans, 32)
                .storeUint(0, 64)
                .storeUint(round.roundSince, 32)
                .storeUint(0, 256)
                .endCell(),
        })
        expect(forged.transactions).toHaveTransaction({
            to: treasury.address,
            body: bodyOp(op.settleParkedLoans),
            success: false,
            exitCode: err.accessDenied,
        })
        const wrongRound = await treasury.sendRetrySettleParked(governor.getSender(), {
            value: '1',
            roundSince: round.roundSince + 1n,
        })
        expect(wrongRound.transactions).toHaveTransaction({
            to: treasury.address,
            body: bodyOp(op.retrySettleParked),
            success: false,
            exitCode: err.unableToParticipate,
        })

        const governorSnapshot = blockchain.snapshot()
        const byHalter = await treasury.sendRetrySettleParked(halter.getSender(), {
            value: '1',
            roundSince: round.roundSince,
        })
        expectTreasuryClean(byHalter)
        expect(repayments([asResult(transactions), byHalter])).toEqual(unbrokenRepayments)
        const rsf = recoverStakeFee([asResult(transactions)])
        const charges = await fineCharges(requests, answersIn([asResult(transactions)]), rsf)
        expect(charges.get(round.lent[1].key)).toBeBetween('100', '101')

        await blockchain.loadFrom(governorSnapshot)
        const byGovernor = await treasury.sendRetrySettleParked(governor.getSender(), {
            value: '1',
            roundSince: round.roundSince,
        })
        expectTreasuryClean(byGovernor)
        expect(repayments([asResult(transactions), byGovernor])).toEqual(unbrokenRepayments)
    })

    // The reference yield the participation record holds for a round.
    async function storedYield(round: Round): Promise<bigint | undefined> {
        return (await treasury.getTreasuryState()).participations.get(round.roundSince)?.referenceYield
    }

    // What the batch must find in the record: the best elector reward per GRAM of stake among the elected loans.
    function bestYield(requests: Map<bigint, Request>, answers: Map<bigint, Answer>): bigint {
        let best = 0n
        for (const [key, request] of requests) {
            const reward = (answers.get(key)?.electorValue ?? 0n) - stakeBase(request)
            if (reward > toNano('1')) {
                const loanYield = (reward * 1000000000n) / stakeBase(request)
                if (loanYield > best) best = loanYield
            }
        }
        return best
    }

    // Runs the rest of a finish that finishUntilBatch left queued.
    async function drain(iterator: { next: () => Promise<{ done?: boolean }> }) {
        while ((await iterator.next()).done !== true) {
            // nothing: the transactions are not needed
        }
    }

    it('should keep the best yield on the record as answers park, ignoring a loss', async () => {
        const round = await threeLoans()
        const requests = await requestsOf(round)
        // loan 0 earns 5 GRAM more than the others' common yield, loan 1 a fine's worth less, loan 2 loses
        const credits = await creditsFor(round, (index) =>
            index === 0 ? toNano('5') : index === 1 ? -toNano('101') : -toNano('250'),
        )
        await setElector(round, credits)
        expect(await storedYield(round)).toBe(0n)
        const { iterator, transactions } = await finishUntilBatch(round)
        const answers = answersIn([{ transactions }])
        expect(answers.size).toBe(3)
        const best = bestYield(requests, answers)
        expect(best).toBeGreaterThan(0n)
        // the loan that lost parks with a negative reward and counts for nothing
        const lostKey = round.lent[2].key
        const lost = (answers.get(lostKey)?.electorValue ?? 0n) - stakeBase(must(requests.get(lostKey)))
        expect(lost).toBeLessThan(0n)
        expect(await storedYield(round)).toBe(best)
        // it is the first loan's yield, the highest of the three
        const first = must(requests.get(round.lent[0].key))
        const firstReward = must(answers.get(round.lent[0].key)?.electorValue) - stakeBase(first)
        expect(best).toBe((firstReward * 1000000000n) / stakeBase(first))
        await drain(iterator)
        expect((await treasury.getTreasuryState()).participations.size).toBe(0)
    })

    it('should keep a yield of 0 on the record for a round of the older loan code', async () => {
        await deployTreasury(oldLoanCode)
        const round = await threeLoans()
        await setElector(round, await creditsFor(round, (index) => (index === 1 ? -toNano('101') : 0n)))
        const { iterator } = await finishUntilBatch(round)
        expect(await storedYield(round)).toBe(0n)
        await drain(iterator)
    })

    it('should span messages over 49 loans, settle each once and charge the same after a restart', async () => {
        const bids: Bid[] = []
        for (let i = 0; i < 55; i++) {
            bids.push({ loanAmount: '300000', collateral: '200', seatFee: String(5 + (i % 3)) })
        }
        const round = await stageRound(bids, '20000000')
        expect(round.lent).toHaveLength(55)
        await validate(round)
        const requests = await requestsOf(round)
        const credits = await creditsFor(round, (index) => (index === 1 ? -toNano('101') : 0n))
        const snapshot = blockchain.snapshot()

        await setElector(round, credits)
        const unbroken = await treasury.sendFinishParticipation({ roundSince: round.roundSince })
        expectTreasuryClean(unbroken)
        expect(sent(unbroken, op.settleParkedLoans).length).toBeGreaterThan(1)
        const unbrokenRepayments = repayments([unbroken])
        expect(unbrokenRepayments.size).toBe(55)
        const rsf = recoverStakeFee([unbroken])
        const charges = await fineCharges(requests, answersIn([unbroken]), rsf)
        expect(must(charges.get(round.lent[1].key))).toBeGreaterThan(0n)
        expectSettled([unbroken], requests, rsf, charges)

        // the same finish with the chain stopped after its first batch message: some loans settled, not all
        await blockchain.loadFrom(snapshot)
        await setElector(round, credits)
        const finish = external({
            to: treasury.address,
            body: beginCell()
                .storeUint(op.finishParticipation, 32)
                .storeUint(0, 64)
                .storeUint(round.roundSince, 32)
                .endCell(),
        })
        const iterator = await blockchain.sendMessageIter(finish, { allowParallel: true })
        const stopped: BlockchainTransaction[] = []
        for (;;) {
            const next = await iterator.next()
            if (next.done) throw new Error('the chain ended before its first batch message')
            stopped.push(next.value)
            if (next.value.inMessage != null && bodyOp(op.settleParkedLoans)(next.value.inMessage.body)) break
        }
        const settledByFirst = stopped
            .filter((tx) => tx.inMessage != null && bodyOp(op.settleParkedLoans)(tx.inMessage.body))
            .flatMap((tx) => [...tx.outMessages.values()])
            .filter((m) => bodyOp(op.loanResult)(m.body)).length
        expect(settledByFirst).toBeGreaterThan(0)
        expect(settledByFirst).toBeLessThan(55)
        expect((await treasury.getParticipation(round.roundSince)).state).toBe(ParticipationState.Recovering)

        const restart = await treasury.sendRetrySettleParked(halter.getSender(), {
            value: '1',
            roundSince: round.roundSince,
        })
        expectTreasuryClean(restart)
        const asStopped = { transactions: stopped, externals: stopped.flatMap((tx) => tx.externals) }
        expect(repayments([asStopped, restart])).toEqual(unbrokenRepayments)
        expect(sent(restart, op.burnAll)).toHaveLength(1)
        expect((await treasury.getTreasuryState()).participations.size).toBe(0)
    }, 600000)

    it('should settle an answer at once, with no charge, while the round is held', async () => {
        const round = await threeLoans()
        const requests = await requestsOf(round)
        await setElector(round, await creditsFor(round, (index) => (index === 1 ? -toNano('101') : 0n)))
        // the round's recover_stake_fee, which every reward is net of, from a finish that is then undone
        const held = blockchain.snapshot()
        const rsf = recoverStakeFee([await treasury.sendFinishParticipation({ roundSince: round.roundSince })])
        await blockchain.loadFrom(held)

        passRoundVset()
        const results: SendMessageResult[] = []
        for (const lent of round.lent) {
            const pull = await treasury.sendSendMessageToLoan(governor.getSender(), {
                value: '1',
                borrower: lent.borrower,
                roundSince: round.roundSince,
                message: beginCell().storeUint(op.proxyRecoverStake, 32).storeUint(0, 64).endCell(),
            })
            expect(sent(pull, op.settleParkedLoans)).toHaveLength(0)
            expect(logs(pull, repaymentTopic)).toHaveLength(1)
            expect(sent(pull, op.loanResult, lent.borrower)).toHaveLength(1)
            results.push(pull)
        }
        expect((await treasury.getTreasuryState()).participations.size).toBe(0)
        // the fined loan too settles as the live code settles it
        expectSettled(results, requests, rsf)
    })

    it('should settle an instant rejection at once, as the live code does', async () => {
        const round = await stageRound(threeBids, '1000000', { instantRejection: true })
        const result = round.participate
        expect(logs(result, repaymentTopic)).toHaveLength(3)
        expect(sent(result, op.settleParkedLoans)).toHaveLength(0)
        for (const lent of round.lent) {
            expect(result.transactions).toHaveTransaction({
                from: electorAddress,
                to: lent.loan,
                body: bodyOp(op.newStakeError),
                success: true,
            })
            expect(sent(result, op.loanResult, lent.borrower)).toHaveLength(1)
        }
        expect((await treasury.getTreasuryState()).participations.size).toBe(0)
    })
})
