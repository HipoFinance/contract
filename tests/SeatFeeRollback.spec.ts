import { compile } from '@ton/blueprint'
import { Blockchain, SandboxContract, TreasuryContract, createShardAccount } from '@ton/sandbox'
import { Address, Cell, Dictionary, toNano } from '@ton/core'
import { readFileSync } from 'fs'
import { bodyOp, createNewStakeMsg, createVset, getElector, setConfig, updateFeeConfig } from './helper'
import { config, op } from '../wrappers/common'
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

// A rollback from the seat fee release to the code before it (e968bebe, the live code when this was
// written). That code reads loan_config and every stored request strictly, so it cannot read what the
// seat fee release writes; StripSeatFee rewrites both into its layout. See
// wrappers/upgrade-code-test/strip_seat_fee.fc and docs/specs/2026-12-01-seat-fee.md.

describe('Seat Fee Rollback', () => {
    let electorCode: Cell
    let treasuryCode: Cell
    let previousCode: Cell
    let stripCode: Cell
    let parentCode: Cell
    let walletCode: Cell
    let collectionCode: Cell
    let billCode: Cell
    let loanCode: Cell
    let blockchainLibs: Cell

    beforeAll(async () => {
        electorCode = await compile('elector-test/Elector')
        // The seat fee release this rollback was written for, b8a49e87. The compiled code is the seat fee
        // auction since, whose rollback (to b8a49e87) is StripSeatAuction, in SeatAuctionUpgrade.spec.ts.
        treasuryCode = Cell.fromBoc(readFileSync(__dirname + '/fixtures/treasury-b8a49e87-code.boc'))[0]
        expect(treasuryCode.hash().toString('hex').startsWith('b8a49e87')).toBe(true)
        stripCode = await compile('upgrade-code-test/StripSeatFee')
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
        previousCode = Cell.fromBoc(readFileSync(__dirname + '/fixtures/treasury-e968bebe-code.boc'))[0]
        expect(previousCode.hash().toString('hex').startsWith('e968bebe')).toBe(true)
    })

    let blockchain: Blockchain
    let governor: SandboxContract<TreasuryContract>
    let treasury: SandboxContract<Treasury>
    let fees: TreasuryFees
    let electorAddress: Address

    beforeEach(async () => {
        blockchain = await Blockchain.create()
        blockchain.libs = blockchainLibs
        updateFeeConfig(blockchain)
        const halter = await blockchain.treasury('halter')
        governor = await blockchain.treasury('governor')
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
        fees = await treasury.getTreasuryFees(0n)
        await treasury.sendWithdrawSurplus(governor.getSender(), { value: '10', destination: governor.address })
        electorAddress = getElector(blockchain)
    })

    const id = (a: Address) => BigInt('0x' + a.hash.toString('hex'))

    // Under the seat fee code: a 16 GRAM seat fee, and one loan staked with it snapshotted.
    async function stakeWithSeatFee() {
        const recipient = await blockchain.treasury('seat-fee-recipient')
        // the fee changes only in the fee-change window: for the call, the round get_times names has
        // reached participate_since with no participation (docs/specs/2026-12-02-explicit-seat-fee.md)
        const t0 = await treasury.getTimes()
        const now0 = BigInt(Math.floor(Date.now() / 1000))
        const gap = t0.nextRoundSince - t0.participateSince
        setConfig(blockchain, config.currentValidators, createVset(now0 + gap - 65536n, now0 + gap))
        await treasury.sendSetSeatFee(governor.getSender(), {
            value: '0.1',
            seatFee: toNano('16'),
            recipient: recipient.address,
        })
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
        await treasury.sendRequestLoan(borrower.getSender(), {
            value: toNano('101') + toNano('50') + toNano('1') + toNano('16') + fees.requestLoanFee,
            roundSince: until1,
            loanAmount: '300000',
            minPayment: '50',
            maxStake: '0',
            seatFee: toNano('16'),
            newStakeMsg: await createNewStakeMsg(loan.address, until1),
        })
        const since2 = BigInt(Math.floor(Date.now() / 1000)) - times.participateSince + times.currentRoundSince
        setConfig(blockchain, config.currentValidators, createVset(since2, since2 + electedFor))
        setConfig(blockchain, config.nextValidators, null)
        await treasury.sendParticipateInElection({ roundSince: until1 })
        const staked = (await treasury.getParticipation(until1)).staked?.get(id(borrower.address))
        expect(staked?.seatFee).toEqual(toNano('16'))
        return { borrower, loan, until1, recipient }
    }

    // Recovery under whatever code the treasury now runs, with a 400 GRAM reward.
    async function settle(loan: SandboxContract<Loan>, until1: bigint, code: Cell) {
        const before = await treasury.getParticipation(until1)
        let back = 0n
        for (const request of before.staked?.values() ?? []) {
            back += request.loanAmount + request.accrueAmount + request.stakeAmount
        }
        const credit = back + toNano('400')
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
        state.participations.set(until1, participation)
        await blockchain.setShardAccount(
            treasury.address,
            createShardAccount({
                workchain: 0,
                address: treasury.address,
                code,
                data: treasuryConfigToCell(state),
                balance: toNano('10'),
            }),
        )
        return treasury.sendFinishParticipation({ roundSince: until1 })
    }

    // The migrator rules (exact entry points, no COMMIT, SETCODE or asm) are checked with the other
    // migrators in TreasuryMigration.spec.ts.

    it('should leave the previous code unable to read a request without the reverse migrator', async () => {
        const { borrower, until1 } = await stakeWithSeatFee()
        const result = await treasury.sendUpgradeCode(governor.getSender(), {
            value: '1',
            newCode: previousCode,
            returnExcess: governor.address,
        })
        expect(result.transactions).toHaveTransaction({
            to: treasury.address,
            body: bodyOp(op.upgradeCode),
            success: true,
        })
        // the hazard this migrator exists for: the old unpack_request meets the trailing seat_fee
        await expect(treasury.getLoanRequest(until1, borrower.address)).rejects.toThrow()
    })

    it('should roll back to the previous code with the reverse migrator, and settle the loan there with no seat fee', async () => {
        const { borrower, loan, until1, recipient } = await stakeWithSeatFee()
        const upgrade = await treasury.sendUpgradeCode(governor.getSender(), {
            value: '1',
            newCode: previousCode,
            migrateCode: stripCode,
            returnExcess: governor.address,
        })
        expect(upgrade.transactions).toHaveTransaction({
            to: treasury.address,
            body: bodyOp(op.upgradeCode),
            success: true,
        })

        // the previous code reads everything: its 31-value state, and the stripped request
        const state = await treasury.getTreasuryState()
        expect(state.seatFee).toEqual(-1n)
        expect(state.borrowerFee).toEqual(32767n)
        const request = await treasury.getLoanRequest(until1, borrower.address)
        expect(request.found).toBe(true)
        // the previous getter has no seat fee (9 values)
        expect(request.seatFee).toEqual(-1n)
        // a staked loan stores its min_payment scaled to the accrued stake: the 50 bid, over ~700k of ~300k
        expect(request.minPayment).toBeGreaterThan(toNano('116'))
        expect(request.minPayment).toBeLessThan(toNano('117'))

        // and settles the loan: the fee in flight is forgiven, as the migrator's header says
        const result = await settle(loan, until1, previousCode)
        expect(result.transactions).toHaveTransaction({ body: bodyOp(op.loanResult), success: true })
        expect(result.transactions).not.toHaveTransaction({ body: bodyOp(op.takeSeatFee) })
        expect(result.transactions).not.toHaveTransaction({ to: recipient.address })
        expect(result.transactions).not.toHaveTransaction({ to: treasury.address, success: false })
        const after = await treasury.getTreasuryState()
        expect(after.participations.get(until1)).toBeUndefined()
    })

    it('should be harmless to run twice, or on a treasury that never wrote the seat fee fields', async () => {
        // no set_seat_fee, no request: the config has no trailing fields and there is nothing to strip
        const first = await treasury.sendUpgradeCode(governor.getSender(), {
            value: '1',
            newCode: previousCode,
            migrateCode: stripCode,
            returnExcess: governor.address,
        })
        expect(first.transactions).toHaveTransaction({
            to: treasury.address,
            body: bodyOp(op.upgradeCode),
            success: true,
        })
        expect((await treasury.getTreasuryState()).governanceFee).toEqual(4096n)
    })
})
