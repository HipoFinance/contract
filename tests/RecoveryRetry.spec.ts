import { compile } from '@ton/blueprint'
import {
    Blockchain,
    SandboxContract,
    SendMessageResult,
    TreasuryContract,
    createEmptyShardAccount,
    createShardAccount,
} from '@ton/sandbox'
import { Address, Cell, Dictionary, DictionaryValue, beginCell, toNano } from '@ton/core'
import '@ton/test-utils'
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
import { Loan } from '../wrappers/Loan'
import {
    ParticipationState,
    Treasury,
    TreasuryFees,
    emptyDictionaryValue,
    parkedAnswers,
    participationDictionaryValue,
    treasuryConfigToCell,
} from '../wrappers/Treasury'
import { Elector, createElectionConfig, electorConfigToCell } from '../wrappers/elector-test/Elector'
import { Parent } from '../wrappers/Parent'
import { buildBlockchainLibraries, exportLibCode } from '../wrappers/Librarian'
import { checkLostLoans } from '../scripts/settleLostLoans'

// A recover_stake_result with ok? false that carries less than the loan's principal is a no-credit answer:
// the elector had nothing to give yet. The treasury puts the loan back in staked and books nothing; the
// halter or governor asks again with retry_recover_stakes, and the governor can give the round up with
// settle_lost_loans, after which a no-credit answer settles as a loss as before. vset_changed holds the
// stake for the larger of the stored and the current config 15 stake_held_for. See
// docs/specs/2026-12-16-recovery-retry-and-governance-guards.md, Decisions 1 to 3.
//
// The round is the one tests/BorrowerRefund.spec.ts builds: three bids, two lent (300000 each plus a
// share-only top-up of about 50000), against the real loan contract and the sandbox elector, whose
// credits each test sets. The pool floor (60 GRAM per loan) and the burn floor (1 GRAM) bind at the
// rewards used here, so the pool's take and the burn do not depend on the few hundredths of a GRAM the
// put-back's gas costs, and a retried loan can be compared with a first-time recovery exactly.

const repaymentTopic = 0x2n
const deficitTopic = 0x5n

// The past election entry the sandbox elector stores inline under its id: unfreeze_at, stake_held,
// vset_hash, frozen_dict, total_stake, bonuses, complaints. Only its key is read here.
const pastElectionValue: DictionaryValue<Cell> = {
    serialize: (src, builder) => builder.storeSlice(src.beginParse()),
    parse: (src) => src.asCell(),
}

describe('RecoveryRetry', () => {
    let electorCode: Cell
    let treasuryCode: Cell
    let parentCode: Cell
    let walletCode: Cell
    let collectionCode: Cell
    let billCode: Cell
    let loanCode: Cell
    // the loan code stored whole, as the migrator AddLoanCode202612 stores it on mainnet, not as a library cell
    let fullLoanCode: Cell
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
        fullLoanCode = mainLoanCode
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
    const deadShares = toNano('10')

    beforeEach(async () => {
        blockchain = await Blockchain.create()
        blockchain.libs = blockchainLibs
        updateFeeConfig(blockchain)
        halter = await blockchain.treasury('halter')
        governor = await blockchain.treasury('governor')
        recipient = await blockchain.treasury('recipient')
        treasury = blockchain.openContract(
            Treasury.createFromConfig(
                {
                    totalCoins: deadShares,
                    totalTokens: deadShares,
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
                    // 10%, so every loan pays a burn, at least fee::min_burn
                    borrowerFee: 6553n,
                    // 60 GRAM of pool floor on each 300000 loan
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
        parent = blockchain.openContract(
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
        electorAddress = getElector(blockchain)
    })

    // Stores the loan code whole, as AddLoanCode202612 does on mainnet: a loan of this code pays storage for its
    // twelve cells, about 0.0156 GRAM a day, and with no balance it freezes at 0.1 GRAM of debt.
    async function useFullLoanCode() {
        const state = await treasury.getTreasuryState()
        state.loanCodes = Dictionary.empty(Dictionary.Keys.BigUint(32), Dictionary.Values.Cell()).set(0n, fullLoanCode)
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

    interface Round {
        roundSince: bigint
        borrower2: SandboxContract<TreasuryContract>
        borrower3: SandboxContract<TreasuryContract>
        loan2: SandboxContract<Loan>
        loan3: SandboxContract<Loan>
        participate: SendMessageResult
    }

    function addressKey(address: Address): bigint {
        return BigInt('0x' + address.hash.toString('hex'))
    }

    // Deposits 700000 and places three bids; the two with a seat fee (5 and 6) are lent, the third is
    // refunded. electAt is what the elector does with a new stake: the round's roundSince to accept and
    // hold it, 0 to bounce it straight back (an instant rejection).
    async function stageRound(electAt?: (roundSince: bigint) => bigint): Promise<Round> {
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
                data: electorConfigToCell({
                    currentElection: createElectionConfig({ electAt: electAt ? electAt(until1) : until1 }),
                }),
                balance: toNano('1'),
            }),
        )

        const borrower1 = await blockchain.treasury('borrower1')
        const borrower2 = await blockchain.treasury('borrower2')
        const borrower3 = await blockchain.treasury('borrower3')
        const loan1 = blockchain.openContract(
            Loan.createFromAddress(await treasury.getLoanAddress(borrower1.address, until1)),
        )
        const loan2 = blockchain.openContract(
            Loan.createFromAddress(await treasury.getLoanAddress(borrower2.address, until1)),
        )
        const loan3 = blockchain.openContract(
            Loan.createFromAddress(await treasury.getLoanAddress(borrower3.address, until1)),
        )
        const bids: [SandboxContract<TreasuryContract>, SandboxContract<Loan>, string, string][] = [
            [borrower1, loan1, '302000', '0'],
            [borrower2, loan2, '300000', '5'],
            [borrower3, loan3, '300000', '6'],
        ]
        for (const [borrower, loan, loanAmount, seatFee] of bids) {
            const bid = await treasury.sendRequestLoanV2(borrower.getSender(), {
                value: toNano('200') + fees.requestLoanFee,
                roundSince: until1,
                loanAmount,
                seatFee,
                maxStake: '0',
                newStakeMsg: await createNewStakeMsg(loan.address, until1),
            })
            expect(bid.transactions).toHaveTransaction({ to: treasury.address, success: true })
        }

        const since2 = BigInt(Math.floor(Date.now() / 1000)) - times.participateSince + times.currentRoundSince
        setConfig(blockchain, config.currentValidators, createVset(since2, since2 + electedFor))
        setConfig(blockchain, config.nextValidators, null)
        const participate = await treasury.sendParticipateInElection({ roundSince: until1 })

        return { roundSince: until1, borrower2, borrower3, loan2, loan3, participate }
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

    // What each loan's stake will be credited with: its whole stake plus a reward of `bonus`.
    async function creditsFor(round: Round, bonus: bigint): Promise<Map<Address, bigint>> {
        const participation = await treasury.getParticipation(round.roundSince)
        const credits = new Map<Address, bigint>()
        for (const [borrower, loan] of [
            [round.borrower2, round.loan2],
            [round.borrower3, round.loan3],
        ] as const) {
            const request =
                participation.staked?.get(addressKey(borrower.address)) ??
                participation.recovering?.get(addressKey(borrower.address))
            if (request == null) throw new Error('the loan is not staked')
            credits.set(loan.address, request.loanAmount + request.accrueAmount + request.stakeAmount + bonus)
        }
        return credits
    }

    // Replaces the elector's state: these credits (none means nothing to give yet), and these past elections.
    async function setElector(credits: Map<Address, bigint>, roundSince: bigint, pastElectionIds: bigint[] = []) {
        const creditDict = Dictionary.empty(Dictionary.Keys.BigUint(256), Dictionary.Values.BigVarUint(4))
        let total = 0n
        for (const [loan, amount] of credits) {
            creditDict.set(addressKey(loan), amount)
            total += amount
        }
        const pastElections = Dictionary.empty(Dictionary.Keys.Uint(32), pastElectionValue)
        for (const id of pastElectionIds) {
            pastElections.set(
                Number(id),
                beginCell()
                    .storeUint(id + 1000n, 32)
                    .storeUint(1000, 32)
                    .storeUint(0, 256)
                    .storeDict(null)
                    .storeCoins(0)
                    .storeCoins(0)
                    .storeDict(null)
                    .endCell(),
            )
        }
        await blockchain.setShardAccount(
            electorAddress,
            createShardAccount({
                workchain: -1,
                address: electorAddress,
                code: electorCode,
                data: electorConfigToCell({
                    currentElection: createElectionConfig({ electAt: roundSince }),
                    credits: creditDict,
                    pastElections:
                        pastElectionIds.length > 0 ? beginCell().storeDictDirect(pastElections).endCell() : undefined,
                }),
                balance: total + toNano('1'),
            }),
        )
    }

    // The value of every message the treasury sent with this op, to this destination when given.
    function sent(result: SendMessageResult, sentOp: number, destination?: Address): bigint[] {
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

    // The value of the recover_stake_result each loan sent to the treasury.
    function answers(result: SendMessageResult, loan: Address): bigint[] {
        return result.transactions
            .filter(
                (tx) =>
                    tx.inMessage?.info.type === 'internal' &&
                    tx.inMessage.info.src.equals(loan) &&
                    tx.inMessage.info.dest.equals(treasury.address) &&
                    bodyOp(op.recoverStakeResult)(tx.inMessage.body),
            )
            .map((tx) => (tx.inMessage?.info.type === 'internal' ? tx.inMessage.info.value.coins : 0n))
    }

    function logs(result: SendMessageResult, topic: bigint): Cell[] {
        return result.externals
            .filter((ext) => (ext.info.dest as { value?: bigint } | undefined)?.value === topic)
            .map((ext) => ext.body)
    }

    function sum(values: bigint[]): bigint {
        return values.reduce((a, b) => a + b, 0n)
    }

    // The recover_stake_fee the treasury sent with a proxy_recover_stake: the delivered value plus the whole
    // forward fee (the message carries two thirds of it, the first third was taken when it was sent).
    function recoverStakeFee(result: SendMessageResult): bigint {
        const tx = result.transactions.find(
            (tx) =>
                tx.inMessage?.info.type === 'internal' &&
                tx.inMessage.info.src.equals(treasury.address) &&
                bodyOp(op.proxyRecoverStake)(tx.inMessage.body),
        )
        if (tx?.inMessage?.info.type !== 'internal') throw new Error('no proxy_recover_stake')
        return tx.inMessage.info.value.coins + (tx.inMessage.info.forwardFee * 3n) / 2n
    }

    // Every treasury transaction ran its compute and action phases to the end, with nothing skipped.
    function expectTreasuryClean(result: SendMessageResult) {
        for (const tx of result.transactions) {
            if (tx.address !== addressKey(treasury.address)) continue
            const desc = tx.description
            if (desc.type !== 'generic') continue
            expect(desc.computePhase.type === 'vm' && desc.computePhase.success).toBe(true)
            expect(desc.actionPhase?.success ?? true).toBe(true)
            expect(desc.actionPhase?.skippedActions ?? 0).toBe(0)
        }
    }

    // A recover_stake_result as the loan would send it, delivered from the loan's address.
    async function answerFromLoan(round: Round, borrower: Address, loan: Address, value: bigint, ok: boolean) {
        return treasury.sendMessage(blockchain.sender(loan), {
            value,
            body: beginCell()
                .storeUint(op.recoverStakeResult, 32)
                .storeUint(0, 64)
                .storeBit(ok)
                .storeAddress(borrower)
                .storeUint(round.roundSince, 32)
                .endCell(),
        })
    }

    async function snapshotOf(roundSince: bigint) {
        const state = await treasury.getTreasuryState()
        const participation = state.participations.get(roundSince)
        return {
            deficit: state.deficit,
            totalCoins: state.totalCoins,
            totalRequestFees: state.totalRequestFees,
            totalBorrowersStake: state.totalBorrowersStake,
            state: participation?.state,
            size: participation?.size,
            pendingTake: participation?.pendingTake,
            totalRecovered: participation?.totalRecovered,
            stakeHeldUntil: participation?.stakeHeldUntil,
            staked: participation?.staked?.keys().sort() ?? [],
            recovering: participation?.recovering?.keys().sort() ?? [],
            parked:
                participation?.state === ParticipationState.Recovering
                    ? parkedAnswers(participation.accrued).keys().sort()
                    : [],
        }
    }

    it('should put a loan back in staked on a no-credit answer, booking nothing', async () => {
        const round = await stageRound()
        await validate(round)
        await setElector(new Map(), round.roundSince) // the elector has nothing to give yet

        const before = await snapshotOf(round.roundSince)
        expect(before.staked).toHaveLength(2)
        const result = await treasury.sendFinishParticipation({ roundSince: round.roundSince })
        const fee = recoverStakeFee(result)

        for (const loan of [round.loan2, round.loan3]) {
            expect(result.transactions).toHaveTransaction({
                from: electorAddress,
                to: loan.address,
                body: bodyOp(op.recoverStakeError),
                success: true,
            })
            const [incoming] = answers(result, loan.address)
            expect(incoming).toBeBetween('1', '1.5') // the 1 GRAM confirmation and the rest of the gas
            const [back] = sent(result, op.topUp, loan.address)
            // the treasury keeps nothing: the whole answer goes back, less only the top_up's masterchain
            // forward fee (0.01 GRAM here)
            const kept = incoming - back
            expect(kept).toBeGreaterThan(0n)
            expect(kept).toBeLessThanOrEqual(toNano('0.011'))
            expect(kept).toBeLessThan(fee)
            expect(result.transactions).toHaveTransaction({
                from: treasury.address,
                to: loan.address,
                body: bodyOp(op.topUp),
                success: true,
            })
        }
        for (const nothing of [op.loanResult, op.takeBorrowerFee, op.takeSeatFee, op.takeProfit, op.burnAll]) {
            expect(sent(result, nothing)).toHaveLength(0)
        }
        expect(logs(result, repaymentTopic)).toHaveLength(0)
        expect(logs(result, deficitTopic)).toHaveLength(0)
        expectTreasuryClean(result)

        const after = await snapshotOf(round.roundSince)
        expect(after.state).toBe(ParticipationState.Recovering)
        expect(after.recovering).toHaveLength(0)
        expect(after.staked).toEqual(before.staked)
        expect(after.deficit).toBe(0n)
        expect(after.totalCoins).toBe(before.totalCoins)
        expect(after.totalRequestFees).toBe(before.totalRequestFees)
        expect(after.totalBorrowersStake).toBe(before.totalBorrowersStake)
        expect(after.size).toBe(before.size)
        expect(after.pendingTake).toBe(before.pendingTake)
        expect(after.totalRecovered).toBe(before.totalRecovered)
        expect(after.stakeHeldUntil).toBe(before.stakeHeldUntil)

        accumulateFees(result.transactions)
    })

    // What a settlement paid: each borrower's loan_result, the burns, the seat fees, and total_coins after.
    async function outcome(result: SendMessageResult, round: Round) {
        return {
            loanResult2: sent(result, op.loanResult, round.borrower2.address),
            loanResult3: sent(result, op.loanResult, round.borrower3.address),
            burns: sent(result, op.takeBorrowerFee).sort(),
            seats: sent(result, op.takeSeatFee, recipient.address).sort(),
            totalCoins: (await treasury.getTreasuryState()).totalCoins,
        }
    }

    it("should settle a put-back loan on a paid retry like a first recovery, plus the retry's leftover", async () => {
        const round = await stageRound()
        await validate(round)
        // 80 GRAM of reward: the pool's share passes its 60 GRAM floor, so the batch (which waives the floor of a
        // fully charged loan) and the at-once recovery take the same
        const credits = await creditsFor(round, toNano('80'))
        const snapshot = blockchain.snapshot()

        await setElector(credits, round.roundSince)
        const balanceBefore = await treasury.getBalance()
        const first = await treasury.sendFinishParticipation({ roundSince: round.roundSince })
        const firstTime = await outcome(first, round)
        expect(firstTime.loanResult2).toHaveLength(1)
        expect(firstTime.loanResult3).toHaveLength(1)
        expect(firstTime.burns).toEqual([toNano('1'), toNano('1')]) // the burn floor binds
        expect(firstTime.seats).toEqual([toNano('5'), toNano('6')])
        const firstTimeKept = (await treasury.getBalance()) + sum(sent(first, op.takeProfit)) - balanceBefore

        await blockchain.loadFrom(snapshot)
        await setElector(new Map(), round.roundSince)
        const putBack = await treasury.sendFinishParticipation({ roundSince: round.roundSince })
        expect((await snapshotOf(round.roundSince)).staked).toHaveLength(2)
        await setElector(credits, round.roundSince)
        const paid = await treasury.getRetryRecoverStakesFee(round.roundSince)
        const retry = await treasury.sendRetryRecoverStakes(halter.getSender(), {
            value: paid,
            roundSince: round.roundSince,
        })
        expect(retry.transactions).toHaveTransaction({
            from: treasury.address,
            to: round.loan2.address,
            body: bodyOp(op.proxyRecoverStake),
            success: true,
        })
        expectTreasuryClean(retry)
        const retried = await outcome(retry, round)
        const fee = recoverStakeFee(retry)

        // the pool's share of the retry's leftover, which only the retried answer carries (the floor binds in
        // neither: both take the pool's share of the reward)
        const pooled = retried.totalCoins - firstTime.totalCoins
        expect(pooled).toBeGreaterThanOrEqual(0n)
        expect(pooled).toBeLessThan(2n * fee)
        expect(retried.burns).toEqual(firstTime.burns)
        expect(retried.seats).toEqual(firstTime.seats)
        expect(logs(retry, deficitTopic)).toHaveLength(0)
        // The burn floor binds and the pool takes its share of the reward in both, so each loan_result differs from a
        // first-time recovery's by what the pool leaves of the difference of the two answers. The put-back sent
        // the whole failed answer back to the loan, and the halter paid the retry's recover_stake_fee, so the
        // retried answer carries what that fee left unspent, less the forward fee and the loan's gas of the
        // put-back's top_up. The borrower ends up higher by less than one fee.
        for (const [loan, once, again] of [
            [round.loan2.address, firstTime.loanResult2, retried.loanResult2],
            [round.loan3.address, firstTime.loanResult3, retried.loanResult3],
        ] as const) {
            expect(again).toHaveLength(1)
            const answerDifference = answers(retry, loan)[0] - answers(first, loan)[0]
            expect(again[0] - once[0]).toBeGreaterThan(0n)
            expect(again[0] - once[0]).toBeLessThan(answerDifference)
            expect(answerDifference).toBeGreaterThan(0n)
            expect(answerDifference).toBeLessThan(fee)
        }
        // Across the put-back and the retry, the treasury keeps at least what a first-time recovery keeps: the
        // halter's payment covers the retry's sends and gas, and what it leaves stays as surplus.
        const retryKept =
            (await treasury.getBalance()) +
            sum(sent(putBack, op.takeProfit)) +
            sum(sent(retry, op.takeProfit)) -
            balanceBefore
        console.info(
            'treasury kept, retry less first-time: %s nanoGRAM, of a payment of %s nanoGRAM',
            (retryKept - firstTimeKept).toString(),
            paid.toString(),
        )
        expect(retryKept - firstTimeKept).toBeGreaterThanOrEqual(0n)
        expect(retryKept - firstTimeKept).toBeLessThan(paid)
        expect((await treasury.getTreasuryState()).participations.size).toBe(0)

        accumulateFees(retry.transactions)
    })

    it('should send a small no-credit answer back to the loan whole, less its forward fee', async () => {
        const round = await stageRound()
        await validate(round)
        await setElector(new Map(), round.roundSince)
        const finish = await treasury.sendFinishParticipation({ roundSince: round.roundSince })
        const fee = recoverStakeFee(finish)
        const putBack = await snapshotOf(round.roundSince)
        expect(putBack.staked).toHaveLength(2)

        const balanceBefore = await treasury.getBalance()
        const small = fee / 2n
        const result = await answerFromLoan(round, round.borrower2.address, round.loan2.address, small, false)
        expectTreasuryClean(result)
        const [back] = sent(result, op.topUp, round.loan2.address)
        expect(back).toBeGreaterThan(0n)
        expect(small - back).toBeLessThanOrEqual(toNano('0.011')) // the masterchain forward fee
        expect(logs(result, repaymentTopic)).toHaveLength(0)
        expect(await snapshotOf(round.roundSince)).toEqual(putBack)
        // the treasury keeps nothing of it and pays only this transaction's gas
        const change = (await treasury.getBalance()) - balanceBefore
        expect(change).toBeLessThanOrEqual(0n)
        expect(-change).toBeLessThan(toNano('0.02'))
    })

    it('should refuse a retry_recover_stakes that carries less than get_retry_recover_stakes_fee', async () => {
        const round = await stageRound()
        await validate(round)
        await setElector(new Map(), round.roundSince)
        await treasury.sendFinishParticipation({ roundSince: round.roundSince })
        const putBack = await snapshotOf(round.roundSince)
        expect(putBack.staked).toHaveLength(2)

        const fee = await treasury.getRetryRecoverStakesFee(round.roundSince)
        for (const sender of [halter, governor]) {
            const short = await treasury.sendRetryRecoverStakes(sender.getSender(), {
                value: fee - 1n,
                roundSince: round.roundSince,
            })
            expect(short.transactions).toHaveTransaction({
                from: sender.address,
                to: treasury.address,
                body: bodyOp(op.retryRecoverStakes),
                success: false,
                exitCode: err.insufficientFee,
            })
            expect(sent(short, op.proxyRecoverStake)).toHaveLength(0)
            expect(await snapshotOf(round.roundSince)).toEqual(putBack)
        }

        const exact = await treasury.sendRetryRecoverStakes(halter.getSender(), {
            value: fee,
            roundSince: round.roundSince,
        })
        expectTreasuryClean(exact)
        expect(sent(exact, op.proxyRecoverStake)).toHaveLength(2)
        expect(await snapshotOf(round.roundSince)).toEqual(putBack)
        accumulateFees(exact.transactions)
    })

    it('should cost the treasury nothing over 40 paid retries of a round with no credit', async () => {
        await useFullLoanCode()
        const round = await stageRound()
        await validate(round)
        await setElector(new Map(), round.roundSince)
        await treasury.sendFinishParticipation({ roundSince: round.roundSince })
        let loanBalance = (await blockchain.getContract(round.loan2.address)).balance
        for (let i = 0; i < 40; i++) {
            const fee = await treasury.getRetryRecoverStakesFee(round.roundSince)
            const before = await treasury.getBalance()
            const retry = await treasury.sendRetryRecoverStakes(halter.getSender(), {
                value: fee,
                roundSince: round.roundSince,
            })
            expectTreasuryClean(retry)
            expect(sent(retry, op.proxyRecoverStake)).toHaveLength(2)
            // the halter's payment covers the sends and the gas: the balance never ends lower than before it
            expect(await treasury.getBalance()).toBeGreaterThanOrEqual(before)
            // and each loan keeps what its attempt left unspent, so its balance never falls toward 0
            const now = (await blockchain.getContract(round.loan2.address)).balance
            expect(now).toBeGreaterThanOrEqual(loanBalance)
            loanBalance = now
        }
        const state = await snapshotOf(round.roundSince)
        expect(state.staked).toHaveLength(2)
        expect(state.deficit).toBe(0n)
    })

    it('should keep a put-back loan of the stored code from freezing while the elector holds it 30 days', async () => {
        await useFullLoanCode()
        const round = await stageRound()
        await validate(round)
        const credits = await creditsFor(round, toNano('50'))
        await setElector(new Map(), round.roundSince)
        await treasury.sendFinishParticipation({ roundSince: round.roundSince })
        // more put-backs than the 1 GRAM confirmation would pay for if the treasury kept part of each answer
        for (let i = 0; i < 8; i++) {
            await treasury.sendRetryRecoverStakes(halter.getSender(), {
                value: await treasury.getRetryRecoverStakesFee(round.roundSince),
                roundSince: round.roundSince,
            })
            blockchain.now = (blockchain.now ?? Math.floor(Date.now() / 1000)) + 3600
        }
        // a month with no credit: the loan's storage is paid out of its balance, so the account stays active
        blockchain.now = (blockchain.now ?? 0) + 30 * 86400
        const late = await treasury.sendRetryRecoverStakes(halter.getSender(), {
            value: await treasury.getRetryRecoverStakesFee(round.roundSince),
            roundSince: round.roundSince,
        })
        expectTreasuryClean(late)
        for (const loan of [round.loan2, round.loan3]) {
            const account = (await blockchain.getContract(loan.address)).account.account
            expect(account?.storage.state.type).toBe('active')
            expect(late.transactions).toHaveTransaction({
                from: loan.address,
                to: treasury.address,
                body: bodyOp(op.recoverStakeResult),
                success: true,
            })
        }
        expect((await snapshotOf(round.roundSince)).staked).toHaveLength(2)

        await setElector(credits, round.roundSince)
        const settle = await treasury.sendRetryRecoverStakes(halter.getSender(), {
            value: await treasury.getRetryRecoverStakesFee(round.roundSince),
            roundSince: round.roundSince,
        })
        expectTreasuryClean(settle)
        expect(sent(settle, op.loanResult, round.borrower2.address)).toHaveLength(1)
        expect(sent(settle, op.loanResult, round.borrower3.address)).toHaveLength(1)
        expect(logs(settle, deficitTopic)).toHaveLength(0)
        expect((await treasury.getTreasuryState()).participations.size).toBe(0)
    })

    // A manual pull of a loan: the proxy_recover_stake sent through send_message_to_loan, which only the governor may
    // send.
    async function pull(sender: SandboxContract<TreasuryContract>, round: Round, borrower: Address) {
        return treasury.sendSendMessageToLoan(sender.getSender(), {
            value: '0.12',
            borrower,
            roundSince: round.roundSince,
            message: beginCell().storeUint(op.proxyRecoverStake, 32).storeUint(0, 64).endCell(),
        })
    }

    it("should refuse a halter pull in a recovering round and still accept the governor's", async () => {
        const round = await stageRound()
        await validate(round)
        await setElector(new Map(), round.roundSince)
        await treasury.sendFinishParticipation({ roundSince: round.roundSince })
        // a later vset change, so the pull's vset check passes and only the sender decides
        setConfig(blockchain, config.currentValidators, createVset(5n, 6n))
        const putBack = await snapshotOf(round.roundSince)
        expect(putBack.state).toBe(ParticipationState.Recovering)
        expect(putBack.staked).toHaveLength(2)
        const loanBefore = (await blockchain.getContract(round.loan2.address)).balance

        // a put-back loan would pay each cheap pull's top_up out of its own balance until it froze
        const refused = await pull(halter, round, round.borrower2.address)
        expect(refused.transactions).toHaveTransaction({
            from: halter.address,
            to: treasury.address,
            body: bodyOp(op.sendMessageToLoan),
            success: false,
            exitCode: err.accessDenied,
        })
        expect(refused.transactions).not.toHaveTransaction({ from: treasury.address, to: round.loan2.address })
        expect(await snapshotOf(round.roundSince)).toEqual(putBack)
        expect((await blockchain.getContract(round.loan2.address)).balance).toBe(loanBefore)

        // the governor's pull is the repair tool and still reaches the loan, which answers and is put back
        const repaired = await pull(governor, round, round.borrower2.address)
        expect(repaired.transactions).toHaveTransaction({
            from: treasury.address,
            to: round.loan2.address,
            body: bodyOp(op.proxyRecoverStake),
            success: true,
        })
        expect(repaired.transactions).toHaveTransaction({
            from: round.loan2.address,
            to: treasury.address,
            body: bodyOp(op.recoverStakeResult),
            success: true,
        })
        expectTreasuryClean(repaired)
        expect(await snapshotOf(round.roundSince)).toEqual(putBack)
    })

    it("should refuse a halter pull in a held round and still accept the governor's", async () => {
        const round = await stageRound()
        await validate(round)
        setConfig(blockchain, config.currentValidators, createVset(5n, 6n))
        const held = await snapshotOf(round.roundSince)
        expect(held.state).toBe(ParticipationState.Held)
        const credits = await creditsFor(round, toNano('50'))
        await setElector(credits, round.roundSince)
        const loanBefore = (await blockchain.getContract(round.loan2.address)).balance

        // in held a no-credit answer is put back as well, so the halter's cheap pulls would drain the loan too
        const refused = await pull(halter, round, round.borrower2.address)
        expect(refused.transactions).toHaveTransaction({
            from: halter.address,
            to: treasury.address,
            body: bodyOp(op.sendMessageToLoan),
            success: false,
            exitCode: err.accessDenied,
        })
        expect(refused.transactions).not.toHaveTransaction({ from: treasury.address, to: round.loan2.address })
        expect(await snapshotOf(round.roundSince)).toEqual(held)
        expect((await blockchain.getContract(round.loan2.address)).balance).toBe(loanBefore)

        const pulled = await pull(governor, round, round.borrower2.address)
        expect(pulled.transactions).toHaveTransaction({
            from: treasury.address,
            to: round.loan2.address,
            body: bodyOp(op.proxyRecoverStake),
            success: true,
        })
        // the answer arrives while the round is held and settles at once, as before
        expect(sent(pulled, op.loanResult, round.borrower2.address)).toHaveLength(1)
    })

    it('should never book a loan twice or as a loss: two no-credit answers, then a successful one', async () => {
        const round = await stageRound()
        await validate(round)
        const credits = await creditsFor(round, toNano('50'))
        await setElector(new Map(), round.roundSince)
        await treasury.sendFinishParticipation({ roundSince: round.roundSince })
        const putBack = await snapshotOf(round.roundSince)
        expect(putBack.staked).toHaveLength(2)

        // a duplicate no-credit answer (say a halter's pull) while the loan is already back in staked
        const duplicate = await answerFromLoan(round, round.borrower2.address, round.loan2.address, toNano('1'), false)
        expect(duplicate.transactions).toHaveTransaction({
            from: treasury.address,
            to: round.loan2.address,
            body: bodyOp(op.topUp),
        })
        expectTreasuryClean(duplicate)
        expect(await snapshotOf(round.roundSince)).toEqual(putBack)

        // the retry's own no-credit answers, with the value each loan really holds by then
        const again = await treasury.sendRetryRecoverStakes(halter.getSender(), {
            value: await treasury.getRetryRecoverStakesFee(round.roundSince),
            roundSince: round.roundSince,
        })
        for (const loan of [round.loan2, round.loan3]) {
            // the 1 GRAM confirmation and the first attempt's leftover, sent back whole by the put-back, plus what
            // the retry's fee leaves (loan 2 also holds the top_up of the duplicate answer's put-back)
            const [incoming] = answers(again, loan.address)
            expect(incoming).toBeBetween('0.5', '3')
            expect(again.transactions).toHaveTransaction({
                from: loan.address,
                to: treasury.address,
                body: bodyOp(op.recoverStakeResult),
                success: true,
            })
            expect(sent(again, op.topUp, loan.address)).toHaveLength(1)
        }
        expectTreasuryClean(again)
        expect(logs(again, repaymentTopic)).toHaveLength(0)
        expect(await snapshotOf(round.roundSince)).toEqual(putBack)

        await setElector(credits, round.roundSince)
        const settle = await treasury.sendRetryRecoverStakes(halter.getSender(), {
            value: await treasury.getRetryRecoverStakesFee(round.roundSince),
            roundSince: round.roundSince,
        })
        expect(logs(settle, repaymentTopic)).toHaveLength(2)
        expect(logs(settle, deficitTopic)).toHaveLength(0)
        expect(sent(settle, op.loanResult, round.borrower2.address)).toHaveLength(1)
        expect(sent(settle, op.loanResult, round.borrower3.address)).toHaveLength(1)
        const state = await treasury.getTreasuryState()
        expect(state.deficit).toBe(0n)
        expect(state.participations.size).toBe(0)

        accumulateFees(again.transactions)
    })

    it('should never book a loan twice or as a loss: a successful answer, then two no-credit answers', async () => {
        const round = await stageRound()
        await validate(round)
        const credits = await creditsFor(round, toNano('50'))
        // only loan 2 has its credit yet: its answer parks, loan 3 is put back and holds the batch
        await setElector(new Map([[round.loan2.address, credits.get(round.loan2.address) ?? 0n]]), round.roundSince)
        const finish = await treasury.sendFinishParticipation({ roundSince: round.roundSince })
        expect(logs(finish, repaymentTopic)).toHaveLength(0)
        expect(sent(finish, op.loanResult)).toHaveLength(0)
        expect(sent(finish, op.settleParkedLoans)).toHaveLength(0)
        const parkedOne = await snapshotOf(round.roundSince)
        expect(parkedOne.staked).toEqual([addressKey(round.borrower3.address)])
        expect(parkedOne.recovering).toEqual([addressKey(round.borrower2.address)])
        expect(parkedOne.parked).toEqual([addressKey(round.borrower2.address)])
        expect(parkedOne.state).toBe(ParticipationState.Recovering)

        // two late no-credit answers for the parked loan: nothing is booked, the request stays in recovering, and
        // the treasury keeps the coins, as for any unattributed answer
        for (const value of [toNano('1'), toNano('1.2')]) {
            const late = await answerFromLoan(round, round.borrower2.address, round.loan2.address, value, false)
            expect(late.transactions).toHaveTransaction({
                from: round.loan2.address,
                to: treasury.address,
                success: true,
                outMessagesCount: 0,
            })
            expect(logs(late, repaymentTopic)).toHaveLength(0)
            expect(logs(late, deficitTopic)).toHaveLength(0)
            expect(await snapshotOf(round.roundSince)).toEqual(parkedOne)
        }

        // the put-back loan is retried and answers: the batch runs and each loan settles once
        await setElector(new Map([[round.loan3.address, credits.get(round.loan3.address) ?? 0n]]), round.roundSince)
        const settle = await treasury.sendRetryRecoverStakes(halter.getSender(), {
            value: await treasury.getRetryRecoverStakesFee(round.roundSince),
            roundSince: round.roundSince,
        })
        expectTreasuryClean(settle)
        expect(sent(settle, op.settleParkedLoans)).toHaveLength(1)
        expect(logs(settle, repaymentTopic)).toHaveLength(2)
        expect(sent(settle, op.loanResult, round.borrower2.address)).toHaveLength(1)
        expect(sent(settle, op.loanResult, round.borrower3.address)).toHaveLength(1)
        expect(sent(settle, op.burnAll)).toHaveLength(1)
        const state = await treasury.getTreasuryState()
        expect(state.deficit).toBe(0n)
        expect(state.participations.size).toBe(0)
    })

    it('should settle an instant rejection as before, not put it back', async () => {
        const round = await stageRound(() => 0n) // the elector bounces the new stakes straight back
        const result = round.participate
        for (const [borrower, loan] of [
            [round.borrower2, round.loan2],
            [round.borrower3, round.loan3],
        ] as const) {
            expect(result.transactions).toHaveTransaction({
                from: electorAddress,
                to: loan.address,
                body: bodyOp(op.newStakeError),
                success: true,
            })
            const [incoming] = answers(result, loan.address)
            expect(incoming).toBeGreaterThan(toNano('300000'))
            expect(sent(result, op.topUp, loan.address)).toHaveLength(0)
            // the reward branch: collateral back less the pool floor (60), the burn (1), the seat fee and the
            // round's small loss of fees
            const [refund] = sent(result, op.loanResult, borrower.address)
            const seatFee = borrower === round.borrower2 ? 5n : 6n
            expect(refund).toBeBetween(
                toNano('200') - toNano('61') - toNano(seatFee) - toNano('0.1'),
                toNano('200') - toNano('61') - toNano(seatFee),
            )
        }
        expect(logs(result, repaymentTopic)).toHaveLength(2)
        expect(logs(result, deficitTopic)).toHaveLength(0)
        const state = await treasury.getTreasuryState()
        expect(state.deficit).toBe(0n)
        expect(state.participations.size).toBe(0)
    })

    it('should let only the governor give up a round, and settle a no-credit answer as a loss', async () => {
        const round = await stageRound()
        const someone = await blockchain.treasury('someone')

        // not recovering yet
        const early = await treasury.sendSettleLostLoans(governor.getSender(), {
            value: '1',
            roundSince: round.roundSince,
        })
        expect(early.transactions).toHaveTransaction({
            from: governor.address,
            to: treasury.address,
            body: bodyOp(op.settleLostLoans),
            success: false,
            exitCode: err.unableToParticipate,
        })

        await validate(round)
        await setElector(new Map(), round.roundSince)
        await treasury.sendFinishParticipation({ roundSince: round.roundSince })
        const putBack = await snapshotOf(round.roundSince)
        expect(putBack.staked).toHaveLength(2)

        for (const sender of [halter, someone]) {
            const refused = await treasury.sendSettleLostLoans(sender.getSender(), {
                value: '1',
                roundSince: round.roundSince,
            })
            expect(refused.transactions).toHaveTransaction({
                from: sender.address,
                to: treasury.address,
                body: bodyOp(op.settleLostLoans),
                success: false,
                exitCode: err.accessDenied,
            })
        }
        const missing = await treasury.sendSettleLostLoans(governor.getSender(), {
            value: '1',
            roundSince: round.roundSince + 1n,
        })
        expect(missing.transactions).toHaveTransaction({
            to: treasury.address,
            body: bodyOp(op.settleLostLoans),
            success: false,
            exitCode: err.unableToParticipate,
        })
        expect(await snapshotOf(round.roundSince)).toEqual(putBack)

        const result = await treasury.sendSettleLostLoans(governor.getSender(), {
            value: '1',
            roundSince: round.roundSince,
        })
        expect(result.transactions).toHaveTransaction({
            from: governor.address,
            to: treasury.address,
            body: bodyOp(op.settleLostLoans),
            success: true,
            outMessagesCount: 1,
        })
        for (const loan of [round.loan2, round.loan3]) {
            expect(result.transactions).toHaveTransaction({
                from: treasury.address,
                to: loan.address,
                body: bodyOp(op.proxyRecoverStake),
                success: true,
            })
            expect(result.transactions).toHaveTransaction({
                from: loan.address,
                to: electorAddress,
                body: bodyOp(op.recoverStake),
                success: true,
            })
            expect(sent(result, op.topUp, loan.address)).toHaveLength(0)
        }
        expectTreasuryClean(result)

        // Each loss as the live code books it: the collateral is consumed whole, so the shortfall is the
        // principal plus recover_stake_fee less what came back, and the borrower gets nothing.
        const deficits = logs(result, deficitTopic)
        expect(deficits).toHaveLength(2)
        let total = 0n
        const recoverStakeFees: bigint[] = []
        for (const log of deficits) {
            const s = log.beginParse()
            expect(BigInt(s.loadUint(32))).toBe(round.roundSince)
            const loanAmount = s.loadCoins()
            const accrueAmount = s.loadCoins()
            const incoming = s.loadCoins()
            const shortfall = s.loadCoins()
            total += shortfall
            expect(s.loadCoins()).toBe(total) // the running deficit
            recoverStakeFees.push(shortfall + incoming - loanAmount - accrueAmount)
        }
        expect(recoverStakeFees[0]).toBe(recoverStakeFees[1])
        expect(recoverStakeFees[0]).toBeBetween('0.1', '0.5')
        expect(logs(result, repaymentTopic)).toHaveLength(2)
        expect(sent(result, op.loanResult)).toHaveLength(0)
        const state = await treasury.getTreasuryState()
        expect(state.deficit).toBe(total)
        expect(state.participations.size).toBe(0) // settled, burned and deleted

        accumulateFees(result.transactions)
    })

    it('should keep the given-up mark on a round that is still recovering', async () => {
        const round = await stageRound()
        await validate(round)
        await setElector(new Map(), round.roundSince)
        await treasury.sendFinishParticipation({ roundSince: round.roundSince })
        // loan 2 no longer answers (its proxy_recover_stake bounces), so its request stays in recovering
        await blockchain.setShardAccount(round.loan2.address, createEmptyShardAccount(round.loan2.address))

        const result = await treasury.sendSettleLostLoans(governor.getSender(), {
            value: '1',
            roundSince: round.roundSince,
        })
        // loan 3's no-credit answer is a loss now, and it parks: loan 2 has not answered, so the batch waits
        expect(logs(result, deficitTopic)).toHaveLength(0)
        const after = await snapshotOf(round.roundSince)
        expect(after.state).toBe(ParticipationState.Recovering)
        expect(after.stakeHeldUntil).toBe(1n)
        expect(after.staked).toHaveLength(0)
        expect(after.recovering).toEqual(
            [addressKey(round.borrower2.address), addressKey(round.borrower3.address)].sort(),
        )
        expect(after.parked).toEqual([addressKey(round.borrower3.address)])
        expect(after.size).toBe(1n)
    })

    // config 15: validators_elected_for, elections_start_before, elections_end_before, stake_held_for
    function setStakeHeldFor(stakeHeldFor: bigint) {
        const configDict = Dictionary.loadDirect(
            Dictionary.Keys.BigInt(32),
            Dictionary.Values.Cell(),
            blockchain.config,
        )
        const s = configDict.get(config.election)?.beginParse()
        if (s == null) throw new Error('config 15 is missing')
        setConfig(
            blockchain,
            config.election,
            beginCell()
                .storeUint(s.loadUint(32), 32)
                .storeUint(s.loadUint(32), 32)
                .storeUint(s.loadUint(32), 32)
                .storeUint(stakeHeldFor, 32)
                .endCell(),
        )
    }

    it('should hold the stake for the larger of the stored and the current config 15 stake_held_for', async () => {
        const round = await stageRound()
        const stored = (await treasury.getParticipation(round.roundSince)).stakeHeldFor ?? 0n
        expect(stored).toBeGreaterThan(1000n)

        // lowered after distribute: the stored value stays
        setStakeHeldFor(stored - 1000n)
        setConfig(blockchain, config.currentValidators, createVset(0n, 1n))
        await treasury.sendVsetChanged({ roundSince: round.roundSince })
        const validating = await treasury.getParticipation(round.roundSince)
        expect(validating.state).toBe(ParticipationState.Validating)
        expect(validating.stakeHeldFor).toBe(stored)
        expect(validating.stakeHeldUntil).toBe(1n + stored + 60n)

        // raised: the larger value is stored and used
        setStakeHeldFor(stored + 5000n)
        blockchain.now = 1_900_000_000
        setConfig(blockchain, config.currentValidators, createVset(1n, 2n))
        await treasury.sendVsetChanged({ roundSince: round.roundSince })
        const held = await treasury.getParticipation(round.roundSince)
        expect(held.state).toBe(ParticipationState.Held)
        expect(held.stakeHeldFor).toBe(stored + 5000n)
        expect(held.stakeHeldUntil).toBe(1_900_000_000n + stored + 5000n + 60n)
    })

    it('should raise the stake hold time at the first vset change too', async () => {
        const round = await stageRound()
        const stored = (await treasury.getParticipation(round.roundSince)).stakeHeldFor ?? 0n
        setStakeHeldFor(stored + 7000n)
        setConfig(blockchain, config.currentValidators, createVset(0n, 1n))
        await treasury.sendVsetChanged({ roundSince: round.roundSince })
        const validating = await treasury.getParticipation(round.roundSince)
        expect(validating.stakeHeldFor).toBe(stored + 7000n)
        expect(validating.stakeHeldUntil).toBe(1n + stored + 7000n + 60n)
    })

    it('should refuse to give up in settleLostLoans.ts while a loan has credit or the election is frozen', async () => {
        const round = await stageRound()
        const elector = blockchain.openContract(Elector.createFromAddress(electorAddress))

        // not recovering yet
        await setElector(new Map(), round.roundSince)
        const early = await checkLostLoans(treasury, elector, round.roundSince)
        expect(early.refusals.some((r) => r.includes('not recovering'))).toBe(true)

        await validate(round)
        await treasury.sendFinishParticipation({ roundSince: round.roundSince })
        const credits = await creditsFor(round, toNano('50'))

        await setElector(new Map([[round.loan3.address, credits.get(round.loan3.address) ?? 0n]]), round.roundSince)
        const withCredit = await checkLostLoans(treasury, elector, round.roundSince)
        expect(withCredit.loans).toHaveLength(2)
        expect(withCredit.loans.every((loan) => loan.stage === 'staked')).toBe(true)
        expect(withCredit.refusals).toHaveLength(1)
        expect(withCredit.refusals[0]).toContain(round.loan3.address.toString())

        await setElector(new Map(), round.roundSince, [round.roundSince - 65536n, round.roundSince])
        const frozen = await checkLostLoans(treasury, elector, round.roundSince)
        expect(frozen.electionFrozen).toBe(true)
        expect(frozen.refusals).toHaveLength(1)

        await setElector(new Map(), round.roundSince, [round.roundSince - 65536n])
        const lost = await checkLostLoans(treasury, elector, round.roundSince)
        expect(lost.electionFrozen).toBe(false)
        expect(lost.refusals).toEqual([])
        expect(lost.loans.map((loan) => loan.credit)).toEqual([0n, 0n])
    })
})
