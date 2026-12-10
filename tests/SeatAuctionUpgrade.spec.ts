import { readFileSync } from 'fs'
import { resolve } from 'path'
import { compileFunc } from '@ton-community/func-js'
import { compile } from '@ton/blueprint'
import {
    Blockchain,
    BlockchainTransaction,
    SandboxContract,
    SendMessageResult,
    TreasuryContract,
    createShardAccount,
} from '@ton/sandbox'
import '@ton/test-utils'
import { Address, Cell, Dictionary, toNano } from '@ton/core'
import { bodyOp, createNewStakeMsg, createVset, getElector, setConfig, updateFeeConfig } from './helper'
import { config, op } from '../wrappers/common'
import {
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
import { dryRunUpgrade, formatDryRun } from '../wrappers/migrationDryRun'
import { makePalette } from '../wrappers/colors'

// The upgrade to the seat fee auction and the rollback from it (docs/specs/2026-12-09-seat-fee-auction.md,
// Decision 10 and Compatibility): the SeatAuction migrator refunds every standing bid and writes the
// starting rates, and StripSeatAuction does the reverse for a rollback to b8a49e87. Both refuse to run
// inside a decide chain, within an hour of the next round's base close, and past 250 refunds.

const G = (n: number | string) => toNano(String(n))
const electedFor = 65536n
const electionsEndBefore = 8192n

describe('Seat Auction Upgrade', () => {
    let electorCode: Cell
    let treasuryCode: Cell
    let previousCode: Cell
    let migratorCode: Cell
    let rollbackCode: Cell
    let parentCode: Cell
    let walletCode: Cell
    let collectionCode: Cell
    let billCode: Cell
    let loanCode: Cell
    let blockchainLibs: Cell

    beforeAll(async () => {
        electorCode = await compile('elector-test/Elector')
        treasuryCode = await compile('Treasury')
        migratorCode = await compile('upgrade-code-test/SeatAuction')
        rollbackCode = await compile('upgrade-code-test/StripSeatAuction')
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
    })

    interface Env {
        blockchain: Blockchain
        treasury: SandboxContract<Treasury>
        governor: SandboxContract<TreasuryContract>
        recipient: SandboxContract<TreasuryContract>
        staker: SandboxContract<TreasuryContract>
        fees: TreasuryFees
        electorAddress: Address
        t0: number
    }

    // A treasury on `code`, the clock pinned at t0. The live code (b8a49e87) gets the live values: min_efficiency
    // 600 and a 50 GRAM flat seat fee. The new code gets the starting rates.
    async function makeEnv(code: 'old' | 'new'): Promise<Env> {
        const blockchain = await Blockchain.create()
        blockchain.libs = blockchainLibs
        updateFeeConfig(blockchain)
        const t0 = Math.floor(Date.now() / 1000)
        blockchain.now = t0
        const halter = await blockchain.treasury('halter')
        const governor = await blockchain.treasury('governor')
        const recipient = await blockchain.treasury('seat-fee-recipient')
        const staker = await blockchain.treasury('staker', { balance: G(10000000) })
        const rates =
            code === 'old' ? { minEfficiency: 600n, seatFee: G(50) } : { poolFloorRate: 585938n, minSeatRate: 50000n }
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
                    previousRate: 1_000_000_000n,
                    currentRate: 1_000_000_000n,
                    windowDuration: 0n,
                    lastSettledRound: 0n,
                    halter: halter.address,
                    governor: governor.address,
                    proposedGovernor: null,
                    governanceFee: 0n,
                    borrowerFee: 1000n,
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
                    minRequestStake: 280000n,
                    stakeCapFloor: 2700000n,
                    seatFeeRecipient: recipient.address,
                    ...rates,
                },
                code === 'old' ? previousCode : treasuryCode,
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
        return { blockchain, treasury, governor, recipient, staker, fees, electorAddress: getElector(blockchain), t0 }
    }

    const idOf = (a: Address) => BigInt('0x' + a.hash.toString('hex'))

    // config 34 naming a round `until` as next, with its election far enough away for bids
    function nextRound(e: Env, at: number): bigint {
        e.blockchain.now = at
        const since = BigInt(at)
        setConfig(e.blockchain, config.currentValidators, createVset(since, since + electedFor))
        return since + electedFor
    }

    async function setElector(e: Env, until: bigint, credits?: Dictionary<bigint, bigint>, balance?: bigint) {
        await e.blockchain.setShardAccount(
            e.electorAddress,
            createShardAccount({
                workchain: -1,
                address: e.electorAddress,
                code: electorCode,
                data: electorConfigToCell({ currentElection: createElectionConfig({ electAt: until }), credits }),
                balance: balance ?? G(1),
            }),
        )
    }

    // A bid in the format the treasury's code takes: the live code's request_loan (min_payment 177 GRAM,
    // which passes min_efficiency 600 on 300k, and the stated 50 GRAM fee), or the new request_loan_v2.
    async function bid(
        e: Env,
        code: 'old' | 'new',
        borrower: SandboxContract<TreasuryContract>,
        until: bigint,
        extra: bigint,
    ) {
        const newStakeMsg = await createNewStakeMsg(await e.treasury.getLoanAddress(borrower.address, until), until)
        if (code === 'old') {
            return e.treasury.sendRequestLoan(borrower.getSender(), {
                value: G(177 + 50 + 1 + 101) + extra + e.fees.requestLoanFee,
                roundSince: until,
                loanAmount: G(300000),
                minPayment: G(177),
                maxStake: 0n,
                seatFee: G(50),
                newStakeMsg,
            })
        }
        return e.treasury.sendRequestLoanV2(borrower.getSender(), {
            value: G(176 + 30 + 1 + 101) + extra + e.fees.requestLoanFee,
            roundSince: until,
            loanAmount: G(300000),
            seatFee: G(30),
            maxStake: 0n,
            newStakeMsg,
        })
    }

    // One loan staked in round z, with a 700k deposit, so that it accrues
    async function stakeRound(e: Env, code: 'old' | 'new', at: number) {
        const z = nextRound(e, at)
        await e.treasury.sendDepositCoins(e.staker.getSender(), { value: G(700000) + e.fees.depositCoinsFee })
        await setElector(e, z)
        const borrower = await e.blockchain.treasury('staked-borrower')
        const loan = await e.treasury.getLoanAddress(borrower.address, z)
        const r = await bid(e, code, borrower, z, G(2000))
        expect(r.transactions).toHaveTransaction({ from: borrower.address, to: e.treasury.address, success: true })
        // participate_since of z is now
        const since2 = BigInt(e.blockchain.now ?? 0) + electionsEndBefore + 900n - electedFor
        setConfig(e.blockchain, config.currentValidators, createVset(since2, since2 + electedFor))
        setConfig(e.blockchain, config.nextValidators, null)
        await e.treasury.sendParticipateInElection({ roundSince: z })
        const staked = (await e.treasury.getParticipation(z)).staked?.get(idOf(borrower.address))
        if (staked == null) throw new Error('not staked')
        return { z, borrower, loan, staked }
    }

    // Settles round z under whatever code the treasury runs, with a 400 GRAM reward.
    async function settle(e: Env, s: Awaited<ReturnType<typeof stakeRound>>, at: number) {
        e.blockchain.now = at
        const credit = s.staked.loanAmount + s.staked.accrueAmount + s.staked.stakeAmount + G(400)
        const credits = Dictionary.empty(Dictionary.Keys.BigUint(256), Dictionary.Values.BigVarUint(4))
        credits.set(idOf(s.loan), credit)
        await setElector(e, s.z, credits, credit + G(1))
        setConfig(e.blockchain, config.currentValidators, createVset(0n, 1n))
        await e.treasury.sendVsetChanged({ roundSince: s.z })
        setConfig(e.blockchain, config.currentValidators, createVset(1n, 2n))
        await e.treasury.sendVsetChanged({ roundSince: s.z })
        const contract = await e.blockchain.getContract(e.treasury.address)
        const active = contract.accountState?.type === 'active' ? contract.accountState.state : null
        if (active?.code == null) throw new Error('treasury not active')
        const state = await e.treasury.getTreasuryState()
        const participation = state.participations.get(s.z) ?? {}
        participation.stakeHeldUntil = 0n
        state.participations.set(s.z, participation)
        await e.blockchain.setShardAccount(
            e.treasury.address,
            createShardAccount({
                workchain: 0,
                address: e.treasury.address,
                code: active.code,
                data: treasuryConfigToCell(state),
                balance: contract.balance,
            }),
        )
        const before = (await e.treasury.getTreasuryState()).totalCoins
        const result = await e.treasury.sendFinishParticipation({ roundSince: s.z })
        const after = (await e.treasury.getTreasuryState()).totalCoins
        expect(result.transactions).not.toHaveTransaction({ to: e.treasury.address, success: false })
        return {
            newCoins: after - before,
            seat: valueTo(result, e.recipient.address, op.takeSeatFee),
            burned: valueTo(
                result,
                Address.parse('EQDcjZDWvotoVE0X4HSdt2pR3b2sBZ4XikzSVSdPiqdQMLRK'),
                op.takeBorrowerFee,
            ),
            loanResult: valueTo(result, s.borrower.address, op.loanResult),
        }
    }

    // the op of a transaction's inbound message, or -1 when it has none
    function opOf(t: BlockchainTransaction): number {
        const body = t.inMessage?.body.beginParse()
        return body != null && body.remainingBits >= 32 ? body.loadUint(32) : -1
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

    async function codeHash(e: Env): Promise<string> {
        const c = await e.blockchain.getContract(e.treasury.address)
        if (c.accountState?.type !== 'active') throw new Error('treasury not active')
        return c.accountState.state.code?.hash().toString('hex') ?? ''
    }

    function upgradeTx(e: Env, result: SendMessageResult): BlockchainTransaction {
        const tx = result.transactions.find(
            (t) =>
                t.inMessage?.info.type === 'internal' &&
                t.inMessage.info.dest.equals(e.treasury.address) &&
                opOf(t) === op.upgradeCode,
        )
        if (tx == null) throw new Error('no upgrade transaction')
        return tx
    }

    function gasOf(tx: BlockchainTransaction): bigint {
        if (tx.description.type !== 'generic' || tx.description.computePhase.type !== 'vm') return 0n
        return tx.description.computePhase.gasUsed
    }

    async function upgrade(e: Env, to: 'old' | 'new') {
        return e.treasury.sendUpgradeCode(e.governor.getSender(), {
            value: '2',
            newCode: to === 'new' ? treasuryCode : previousCode,
            migrateCode: to === 'new' ? migratorCode : rollbackCode,
            returnExcess: e.governor.address,
        })
    }

    // Two open rounds of bids, x and then y (the round get_times names as next), at t0 + 1000 and + 2000.
    async function openRounds(e: Env, code: 'old' | 'new', perRound: number) {
        const bidders = new Map<bigint, { borrower: Address; round: bigint }>()
        const rounds: bigint[] = []
        for (const [r, at] of [
            [0, e.t0 + 1000],
            [1, e.t0 + 2000],
        ]) {
            const until = nextRound(e, at)
            rounds.push(until)
            for (let i = 0; i < perRound; i++) {
                const borrower = await e.blockchain.treasury('bidder-' + String(r) + '-' + String(i))
                const result = await bid(e, code, borrower, until, BigInt(i) * 1000n + BigInt(r))
                expect(result.transactions).toHaveTransaction({
                    from: borrower.address,
                    to: e.treasury.address,
                    success: true,
                })
                bidders.set(idOf(borrower.address), { borrower: borrower.address, round: until })
            }
        }
        return { x: rounds[0], y: rounds[1], bidders }
    }

    // ---------------------------------------------------------------------------------------------------
    // The forward migrator
    // ---------------------------------------------------------------------------------------------------

    it('should refund 100 standing bids across two open rounds, lower both counters, and fit the gas', async () => {
        const e = await makeEnv('old')
        const s = await stakeRound(e, 'old', e.t0)
        const { x, y, bidders } = await openRounds(e, 'old', 50)
        const before = await e.treasury.getTreasuryState()
        expect(before.minSeatRate).toEqual(-1n) // the 33-value shape of the live code
        expect(before.seatFee).toEqual(G(50))
        const stakes = new Map<bigint, bigint>()
        for (const round of [x, y]) {
            const requests = before.participations.get(round)?.requests
            expect(requests?.size).toEqual(50)
            for (const [k, v] of requests ?? []) stakes.set(k, v.stakeAmount)
        }
        const refunded = [...stakes.values()].reduce((a, b) => a + b, 0n)

        const result = await upgrade(e, 'new')
        const tx = upgradeTx(e, result)
        expect(tx.description.type === 'generic' && tx.description.aborted).toBe(false)
        expect(await codeHash(e)).toEqual(treasuryCode.hash().toString('hex'))
        const gas = gasOf(tx)
        expect(gas).toBeLessThan(1000000n)
        console.log('seat auction migrator, 100 refunds: upgrade_code gas used', gas)

        // each borrower is refunded exactly its collateral, in one request_rejected
        for (const [k, stake] of stakes) {
            const to = bidders.get(k)?.borrower
            if (to == null) throw new Error('unknown bidder')
            const refunds = result.transactions.filter(
                (t) =>
                    t.inMessage?.info.type === 'internal' &&
                    t.inMessage.info.dest.equals(to) &&
                    opOf(t) === op.requestRejected,
            )
            expect(refunds).toHaveLength(1)
            const info = refunds[0].inMessage?.info
            expect(info?.type === 'internal' ? info.value.coins : -1n).toEqual(stake)
        }
        const after = await e.treasury.getTreasuryState()
        expect(after.totalBorrowersStake).toEqual(before.totalBorrowersStake - refunded)
        // lowered by the live code's request fee per request, which charged it
        expect(after.totalRequestFees).toEqual(before.totalRequestFees - 100n * e.fees.requestLoanFee)
        expect(after.participations.get(x)).toBeUndefined()
        expect(after.participations.get(y)).toBeUndefined()
        expect(after.participations.get(s.z)?.state).toEqual(ParticipationState.Staked)
        // the starting rates, the two stake floors kept, and the 35-value shape
        expect([after.minSeatRate, after.poolFloorRate]).toEqual([50000n, 585938n])
        expect([after.minEfficiency, after.seatFee]).toEqual([0n, 0n])
        expect([after.minRequestStake, after.stakeCapFloor]).toEqual([280000n, 2700000n])
        expect(after.seatFeeRecipient?.equals(e.recipient.address)).toBe(true)
        expect(after.totalCoins).toEqual(before.totalCoins)
    }, 300000)

    it('should settle a loan staked before the upgrade exactly as the old code does, and take new bids after it', async () => {
        const e = await makeEnv('old')
        const s = await stakeRound(e, 'old', e.t0)
        const { y } = await openRounds(e, 'old', 3)
        const snapshot = e.blockchain.snapshot()
        const at = e.t0 + 3000

        // the old code, no upgrade
        const old = await settle(e, s, at)
        await e.blockchain.loadFrom(snapshot)

        e.blockchain.now = e.t0 + 2500
        const result = await upgrade(e, 'new')
        expect(result.transactions).toHaveTransaction({
            to: e.treasury.address,
            body: bodyOp(op.upgradeCode),
            success: true,
        })
        // a new bid creates the round's participation again
        setConfig(e.blockchain, config.currentValidators, createVset(y - electedFor, y))
        const newcomer = await e.blockchain.treasury('newcomer')
        const r = await bid(e, 'new', newcomer, y, 0n)
        expect(r.transactions).toHaveTransaction({ from: newcomer.address, to: e.treasury.address, success: true })
        const p = await e.treasury.getParticipation(y)
        expect(p.state).toEqual(ParticipationState.Open)
        expect(p.requests?.size).toEqual(1)

        const now = await settle(e, s, at)
        expect(now).toEqual(old)
        // the old bid and the old flat snapshot settle as they were made: 50 GRAM to the recipient
        expect(now.seat).toEqual(G(50))
        expect(now.newCoins).toBeGreaterThan(0n)
    })

    // ---------------------------------------------------------------------------------------------------
    // The three guards, for both migrators
    // ---------------------------------------------------------------------------------------------------

    const directions: ['old' | 'new', 'old' | 'new'][] = [
        ['old', 'new'],
        ['new', 'old'],
    ]

    for (const [from, to] of directions) {
        const name = from === 'old' ? 'the forward migrator' : 'the rollback migrator'

        it(`should revert ${name} while a participation is distributing`, async () => {
            const e = await makeEnv(from)
            const { x } = await openRounds(e, from, 1)
            const state = await e.treasury.getTreasuryState()
            const p = state.participations.get(x) ?? {}
            p.state = ParticipationState.Distributing
            state.participations.set(x, p)
            const contract = await e.blockchain.getContract(e.treasury.address)
            await e.blockchain.setShardAccount(
                e.treasury.address,
                createShardAccount({
                    workchain: 0,
                    address: e.treasury.address,
                    code: from === 'old' ? previousCode : treasuryCode,
                    data: treasuryConfigToCell(state),
                    balance: contract.balance,
                }),
            )
            const hash = await codeHash(e)
            const result = await upgrade(e, to)
            expect(result.transactions).toHaveTransaction({ to: e.treasury.address, success: false, exitCode: 0xa101 })
            expect(await codeHash(e)).toEqual(hash)
        })

        it(`should revert ${name} from one hour before the base close of the next round, and run a second before`, async () => {
            const e = await makeEnv(from)
            const { y } = await openRounds(e, from, 2)
            const participateSince = y - electionsEndBefore - 900n
            const guard = Number(participateSince - 14400n - 3600n)
            const hash = await codeHash(e)
            const snapshot = e.blockchain.snapshot()

            e.blockchain.now = guard
            const late = await upgrade(e, to)
            expect(late.transactions).toHaveTransaction({ to: e.treasury.address, success: false, exitCode: 0xa102 })
            expect(await codeHash(e)).toEqual(hash)
            e.blockchain.now = guard + 7200
            const later = await upgrade(e, to)
            expect(later.transactions).toHaveTransaction({ to: e.treasury.address, success: false, exitCode: 0xa102 })

            await e.blockchain.loadFrom(snapshot)
            e.blockchain.now = guard - 1
            const inTime = await upgrade(e, to)
            expect(inTime.transactions).toHaveTransaction({
                to: e.treasury.address,
                body: bodyOp(op.upgradeCode),
                success: true,
            })
            expect(await codeHash(e)).toEqual((to === 'new' ? treasuryCode : previousCode).hash().toString('hex'))
            expect((await e.treasury.getTreasuryState()).participations.get(y)).toBeUndefined()
        })

        it(`should revert ${name} past 250 refunds, and when a refund cannot be sent`, async () => {
            const e = await makeEnv(from)
            const { x, y } = await openRounds(e, from, 1)
            const hash = await codeHash(e)
            const state = await e.treasury.getTreasuryState()
            // the guard counts the refunds of every open round: keep x alone, with 251 and then 250
            state.participations.delete(y)
            const p = state.participations.get(x) ?? {}
            const templates: Request[] = [...(p.requests?.values() ?? [])]
            expect(templates).toHaveLength(1)
            const template = templates[0]
            const many = Dictionary.empty(Dictionary.Keys.BigUint(256), requestDictionaryValue)
            for (let i = 1n; i <= 251n; i++) many.set(i, { ...template, stakeAmount: G(1) })
            p.requests = many
            p.size = 251n
            state.participations.set(x, p)
            state.totalBorrowersStake = G(251)
            const contract = await e.blockchain.getContract(e.treasury.address)
            const code = from === 'old' ? previousCode : treasuryCode
            const rewrite = async (data: Cell, balance: bigint) => {
                await e.blockchain.setShardAccount(
                    e.treasury.address,
                    createShardAccount({ workchain: 0, address: e.treasury.address, code, data, balance }),
                )
            }
            await rewrite(treasuryConfigToCell(state), contract.balance + G(300))
            const tooMany = await upgrade(e, to)
            expect(tooMany.transactions).toHaveTransaction({ to: e.treasury.address, success: false, exitCode: 0xa103 })
            expect(await codeHash(e)).toEqual(hash)

            // 250 fit
            many.delete(251n)
            p.size = 250n
            state.totalBorrowersStake = G(250)
            await rewrite(treasuryConfigToCell(state), contract.balance + G(300))
            const snapshot = e.blockchain.snapshot()
            const fits = await upgrade(e, to)
            expect(fits.transactions).toHaveTransaction({
                to: e.treasury.address,
                body: bodyOp(op.upgradeCode),
                success: true,
            })
            expect(
                fits.transactions.filter((t) => opOf(t) === op.requestRejected),
            ).toHaveLength(250)

            // the same 250 with a balance that cannot pay them: the action phase fails and nothing changes
            await e.blockchain.loadFrom(snapshot)
            const dataBefore = treasuryConfigToCell(state).hash().toString('hex')
            await rewrite(treasuryConfigToCell(state), G(20))
            const short = await upgrade(e, to)
            const tx = upgradeTx(e, short)
            expect(tx.description.type === 'generic' && tx.description.aborted).toBe(true)
            expect(tx.description.type === 'generic' ? tx.description.actionPhase?.success : true).toBe(false)
            expect(await codeHash(e)).toEqual(hash)
            const after = await e.blockchain.getContract(e.treasury.address)
            const data = after.accountState?.type === 'active' ? after.accountState.state.data : null
            expect(data?.hash().toString('hex')).toEqual(dataBefore)
            expect(short.transactions).not.toHaveTransaction({
                from: e.treasury.address,
                body: bodyOp(op.requestRejected),
            })
        })
    }

    // ---------------------------------------------------------------------------------------------------
    // The rollback
    // ---------------------------------------------------------------------------------------------------

    it('should roll back to b8a49e87, refund open bids, restore the flat fee and min_efficiency, and settle a new loan there', async () => {
        const e = await makeEnv('new')
        const s = await stakeRound(e, 'new', e.t0)
        // a staked loan under the new code: m' and F' scaled to its top-up
        expect(s.staked.accrueAmount).toBeGreaterThan(G(300000))
        const lent = s.staked.loanAmount + s.staked.accrueAmount
        expect(s.staked.seatFee).toEqual((G(30) * lent) / s.staked.loanAmount)
        const { x, y, bidders } = await openRounds(e, 'new', 3)
        const snapshot = e.blockchain.snapshot()
        const at = e.t0 + 3000

        // the new code, no rollback
        const now = await settle(e, s, at)
        await e.blockchain.loadFrom(snapshot)

        e.blockchain.now = e.t0 + 2500
        const before = await e.treasury.getTreasuryState()
        const result = await upgrade(e, 'old')
        expect(result.transactions).toHaveTransaction({
            to: e.treasury.address,
            body: bodyOp(op.upgradeCode),
            success: true,
        })
        expect(await codeHash(e)).toEqual(previousCode.hash().toString('hex'))
        expect(
            result.transactions.filter((t) => opOf(t) === op.requestRejected),
        ).toHaveLength(bidders.size)
        const after = await e.treasury.getTreasuryState()
        expect(after.participations.get(x)).toBeUndefined()
        expect(after.participations.get(y)).toBeUndefined()
        expect(after.totalRequestFees).toEqual(before.totalRequestFees - 6n * e.fees.requestLoanFee)
        // the old code's 33 values: the flat fee and min_efficiency are back
        expect([after.minEfficiency, after.seatFee, after.minSeatRate]).toEqual([600n, G(50), -1n])
        expect([after.minRequestStake, after.stakeCapFloor]).toEqual([280000n, 2700000n])

        const old = await settle(e, s, at)
        expect(old).toEqual(now)
        expect(old.seat).toEqual(s.staked.seatFee)
    })

    // ---------------------------------------------------------------------------------------------------
    // The dry run in scripts/upgradeCode.ts, given the chain as the script reads it: the config, the clock
    // and the balance
    // ---------------------------------------------------------------------------------------------------

    async function dryRun(e: Env, newCode: Cell, migrateCode: Cell | undefined, now: number) {
        const contract = await e.blockchain.getContract(e.treasury.address)
        const active = contract.accountState?.type === 'active' ? contract.accountState.state : null
        if (active?.code == null || active.data == null) throw new Error('treasury not active')
        return dryRunUpgrade({
            address: e.treasury.address,
            currentCode: active.code,
            currentData: active.data,
            newCode,
            migrateCode,
            governor: e.governor.address,
            returnExcess: e.governor.address,
            config: e.blockchain.config,
            now,
            balance: contract.balance,
        })
    }

    async function standingStakes(e: Env, rounds: bigint[]): Promise<bigint> {
        const state = await e.treasury.getTreasuryState()
        let total = 0n
        for (const round of rounds) {
            for (const request of state.participations.get(round)?.requests?.values() ?? []) total += request.stakeAmount
        }
        return total
    }

    it('should pass the dry run of the forward migrator with standing bids, and fail it past the guard or without the migrator', async () => {
        const e = await makeEnv('old')
        const { x, y } = await openRounds(e, 'old', 3)
        const stakes = await standingStakes(e, [x, y])
        const guard = Number(y - electionsEndBefore - 900n - 14400n - 3600n)

        const result = await dryRun(e, treasuryCode, migratorCode, guard - 1)
        expect(result.failure).toBeUndefined()
        expect(result.ok).toBe(true)
        expect(result.refunds).toEqual({ count: 6, total: stakes })
        const changes = new Map(result.changes.map((c) => [c.field, c.after]))
        expect(changes.get('participations')).toEqual('0 entries')
        expect(changes.get('min_seat_rate')).toEqual('50000')
        expect(changes.get('pool_floor_rate')).toEqual('585938')
        expect(formatDryRun(result, makePalette(false))).toContain('refunds     6 standing bid(s)')

        // past the guard the migrator reverts, and the dry run says so
        const late = await dryRun(e, treasuryCode, migratorCode, guard)
        expect(late.ok).toBe(false)
        expect(late.exitCode).toEqual(0xa102)

        // without the migrator the new code reads the old state, and only the sanity check stops it: the
        // flat 50 GRAM read as the minimum seat rate, and the old bids still standing
        const none = await dryRun(e, treasuryCode, undefined, guard - 1)
        expect(none.ok).toBe(false)
        expect(none.failure).toMatch(/min_seat_rate is 50000000000, outside 0 to 1000000/)
        expect(none.failure).toMatch(new RegExp(`participation ${String(x)} is open with 3 request\\(s\\) made before`))
        expect(none.failure).toMatch(new RegExp(`participation ${String(y)} is open with 3 request\\(s\\) made before`))
        expect(formatDryRun(none, makePalette(false))).toContain('Do not send this upgrade')

        // a code-only upgrade of the new code over its own bids stays allowed
        await upgrade(e, 'new')
        const rebid = await bid(e, 'new', await e.blockchain.treasury('new-bidder'), y, G(1))
        expect(rebid.transactions).toHaveTransaction({ to: e.treasury.address, op: op.requestLoanV2, success: true })
        expect((await e.treasury.getTreasuryState()).participations.get(y)?.requests?.size).toEqual(1)
        const same = await dryRun(e, treasuryCode, undefined, guard - 1)
        expect(same.failure).toBeUndefined()
        expect(same.ok).toBe(true)
        expect(same.changes).toEqual([])
    }, 300000)

    it('should pass the dry run of the rollback migrator with standing bids, and fail it past the guard', async () => {
        const e = await makeEnv('new')
        const { x, y } = await openRounds(e, 'new', 2)
        const stakes = await standingStakes(e, [x, y])
        const guard = Number(y - electionsEndBefore - 900n - 14400n - 3600n)

        const result = await dryRun(e, previousCode, rollbackCode, guard - 1)
        expect(result.failure).toBeUndefined()
        expect(result.ok).toBe(true)
        expect(result.refunds).toEqual({ count: 4, total: stakes })

        const late = await dryRun(e, previousCode, rollbackCode, guard)
        expect(late.ok).toBe(false)
        expect(late.exitCode).toEqual(0xa102)
    }, 300000)

    // A migrator with one line of its source replaced, for the dry run's checks against broken migrators.
    async function brokenMigrator(file: string, original: string, replacement: string): Promise<Cell> {
        const target = 'wrappers/upgrade-code-test/' + file
        const compiled = await compileFunc({
            targets: [target],
            sources: (path: string) => {
                const text = readFileSync(resolve(__dirname, '..', path), 'utf8')
                if (path !== target) return text
                expect(text.split(original)).toHaveLength(2)
                return text.replace(original, replacement)
            },
        })
        if (compiled.status === 'error') throw new Error(compiled.message)
        return Cell.fromBase64(compiled.codeBoc)
    }

    const keepParticipation = ['new_participations~udict_delete?(32, k);', ';; kept']
    const bounceableRefund = ['.store_uint(0x10, 6)', '.store_uint(0x18, 6)']

    it('should fail the dry run of a forward migrator that keeps the bids, refunds bounceable, or keeps the stake total', async () => {
        const e = await makeEnv('old')
        const { x, y } = await openRounds(e, 'old', 2)
        const guard = Number(y - electionsEndBefore - 900n - 14400n - 3600n)

        const keeps = await brokenMigrator('seat_auction.fc', keepParticipation[0], keepParticipation[1])
        const kept = await dryRun(e, treasuryCode, keeps, guard - 1)
        expect(kept.ok).toBe(false)
        expect(kept.failure).toMatch(new RegExp(`was refunded but still has a request in open participation ${String(x)}`))
        expect(kept.failure).toMatch(new RegExp(`participation ${String(y)} is open with 2 request\\(s\\)`))

        const bounces = await brokenMigrator('seat_auction.fc', bounceableRefund[0], bounceableRefund[1])
        const bounced = await dryRun(e, treasuryCode, bounces, guard - 1)
        expect(bounced.ok).toBe(false)
        expect(bounced.failure).toMatch(/upgrade would send 4 refund\(s\) bounceable/)

        const unlowered = await brokenMigrator('seat_auction.fc', 'total_borrowers_stake -= stake_amount;', ';; not lowered')
        const stakeKept = await dryRun(e, treasuryCode, unlowered, guard - 1)
        expect(stakeKept.ok).toBe(false)
        expect(stakeKept.failure).toMatch(/total_borrowers_stake falls by 0 GRAM, not by the [\d.]+ GRAM refunded/)
    }, 300000)

    it('should fail the dry run of a rollback migrator that refunds but keeps the bids', async () => {
        const e = await makeEnv('new')
        const { x, y } = await openRounds(e, 'new', 2)
        const guard = Number(y - electionsEndBefore - 900n - 14400n - 3600n)
        const keeps = await brokenMigrator('strip_seat_auction.fc', keepParticipation[0], keepParticipation[1])
        const kept = await dryRun(e, previousCode, keeps, guard - 1)
        expect(kept.ok).toBe(false)
        expect(kept.failure).toMatch(new RegExp(`was refunded but still has a request in open participation ${String(x)}`))
        expect(kept.failure).toMatch(new RegExp(`participation ${String(y)} is open with 2 request\\(s\\)`))
    }, 300000)

    it('should fail the dry run of an upgrade without the migrator from a treasury with no bids and no seat fee', async () => {
        const e = await makeEnv('old')
        const state = await e.treasury.getTreasuryState()
        state.seatFee = 0n
        const contract = await e.blockchain.getContract(e.treasury.address)
        await e.blockchain.setShardAccount(
            e.treasury.address,
            createShardAccount({
                workchain: 0,
                address: e.treasury.address,
                code: previousCode,
                data: treasuryConfigToCell(state),
                balance: contract.balance,
            }),
        )
        expect((await e.treasury.getTreasuryState()).seatFee).toEqual(0n)
        const y = nextRound(e, e.t0 + 1000)
        const guard = Number(y - electionsEndBefore - 900n - 14400n - 3600n)

        const none = await dryRun(e, treasuryCode, undefined, guard - 1)
        expect(none.ok).toBe(false)
        expect(none.failure).toMatch(/min_seat_rate is 0, not the migrator's 50000/)
        expect(none.failure).toMatch(/pool_floor_rate is 600, not the migrator's 585938/)

        // the same treasury with the migrator passes
        const migrated = await dryRun(e, treasuryCode, migratorCode, guard - 1)
        expect(migrated.failure).toBeUndefined()
        expect(migrated.ok).toBe(true)
    }, 300000)
})
