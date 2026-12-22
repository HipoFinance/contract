import { readFileSync } from 'fs'
import { compile } from '@ton/blueprint'
import { Blockchain, SandboxContract, TreasuryContract, createShardAccount } from '@ton/sandbox'
import '@ton/test-utils'
import { Address, beginCell, Cell, Dictionary, TupleReader, toNano } from '@ton/core'
import {
    between,
    bodyOp,
    createNewStakeMsg,
    createVset,
    getElector,
    logCodeCost,
    logTreasuryFees,
    logWalletFees,
    setConfig,
    updateFeeConfig,
} from './helper'
import { config, err, op } from '../wrappers/common'
import {
    ParticipationState,
    Treasury,
    TreasuryFees,
    emptyDictionaryValue,
    participationDictionaryValue,
    treasuryConfigToCell,
} from '../wrappers/Treasury'
import { Wallet } from '../wrappers/Wallet'
import { Loan } from '../wrappers/Loan'
import { createElectionConfig, electorConfigToCell } from '../wrappers/elector-test/Elector'
import { Parent, metadataDictionaryValue, toMetadataKey } from '../wrappers/Parent'
import { StorageCost } from '../wrappers/storage-cost/StorageCost'
import { buildBlockchainLibraries, exportLibCode } from '../wrappers/Librarian'
import { Collection } from '../wrappers/Collection'
import { Bill } from '../wrappers/Bill'

describe('Getters', () => {
    let electorCode: Cell
    let treasuryCode: Cell
    let parentCode: Cell
    let walletCode: Cell
    let collectionCode: Cell
    let billCode: Cell
    let loanCode: Cell
    let blockchainLibs: Cell
    let librarianCode: Cell
    let mainWalletCode: Cell
    let mainCollectionCode: Cell
    let mainBillCode: Cell
    let mainLoanCode: Cell

    beforeAll(async () => {
        electorCode = await compile('elector-test/Elector')
        treasuryCode = await compile('Treasury')
        parentCode = await compile('Parent')
        mainWalletCode = await compile('Wallet')
        mainCollectionCode = await compile('Collection')
        mainBillCode = await compile('Bill')
        mainLoanCode = await compile('Loan')
        librarianCode = await compile('Librarian')
        walletCode = exportLibCode(mainWalletCode)
        collectionCode = exportLibCode(mainCollectionCode)
        billCode = exportLibCode(mainBillCode)
        loanCode = exportLibCode(mainLoanCode)
        blockchainLibs = buildBlockchainLibraries([mainWalletCode, mainCollectionCode, mainBillCode, mainLoanCode])
    })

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
    })

    it('should calculate code sizes', async () => {
        const oneYear = 60 * 60 * 24 * 365
        const deployer = await blockchain.treasury('deployer')
        const storageCostCode = await compile('storage-cost/StorageCost')
        const storageCost = blockchain.openContract(StorageCost.createFromConfig({}, storageCostCode))
        await storageCost.sendDeploy(deployer.getSender(), { value: '0.1' })

        const cost = await Promise.all([
            storageCost.getStorageCost(false, oneYear, treasuryCode),
            storageCost.getStorageCost(false, oneYear, parentCode),
            storageCost.getStorageCost(true, oneYear, mainWalletCode),
            storageCost.getStorageCost(true, oneYear, mainCollectionCode),
            storageCost.getStorageCost(true, oneYear, mainBillCode),
            storageCost.getStorageCost(true, oneYear, mainLoanCode),
            storageCost.getStorageCost(true, oneYear, librarianCode),
        ])
        logCodeCost(cost)
    })

    it('should return max punishment value', async () => {
        const maxPunishmentMin = await treasury.getMaxPunishment(1n)
        expect(maxPunishmentMin).toBeGramValue('101')

        const maxPunishmentMax = await treasury.getMaxPunishment(5000000000000000000n)
        expect(maxPunishmentMax).toBeGramValue('101')
    })

    it('should return jetton data', async () => {
        const staker = await blockchain.treasury('staker')
        await treasury.sendDepositCoins(staker.getSender(), { value: toNano('10') + fees.depositCoinsFee })
        const newContent = beginCell().storeUint(0, 9).endCell()
        await treasury.sendProxySetContent(governor.getSender(), {
            value: '0.1',
            destination: parent.address,
            newContent: newContent,
        })

        const [totalTokens, mintable, adminAddress, content, code] = await parent.getJettonData()
        expect(totalTokens).toBeGramValue('10')
        expect(mintable).toEqual(true)
        expect(adminAddress).toEqualAddress(treasury.address)
        expect(content.toBoc().toString('base64')).toEqual(newContent.toBoc().toString('base64'))
        expect(code.toBoc().toString('base64')).toEqual(walletCode.toBoc().toString('base64'))
    })

    it('should return loan data', async () => {
        const times = await treasury.getTimes()
        const electedFor = times.nextRoundSince - times.currentRoundSince
        const since1 = BigInt(Math.floor(Date.now() / 1000))
        const until1 = since1 + electedFor
        const vset1 = createVset(since1, until1)
        setConfig(blockchain, config.currentValidators, vset1)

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

        const borrower = await blockchain.treasury('borrower')
        const loanAddress = await treasury.getLoanAddress(borrower.address, until1)
        const loan = blockchain.openContract(Loan.createFromAddress(loanAddress))
        const newStakeMsg = await createNewStakeMsg(loan.address, until1)
        await treasury.sendRequestLoanV2(borrower.getSender(), {
            value: toNano('151') + fees.requestLoanFee, // 101 (max punishment) + 50 (min payment) + fee
            roundSince: until1,
            loanAmount: '300000',
            seatFee: '50',
            maxStake: '0',
            newStakeMsg: newStakeMsg,
        })

        const since2 = BigInt(Math.floor(Date.now() / 1000)) - times.participateSince + times.currentRoundSince
        const until2 = since2 + electedFor
        const vset2 = createVset(since2, until2)
        setConfig(blockchain, config.currentValidators, vset2)
        setConfig(blockchain, config.nextValidators, null)
        await treasury.sendParticipateInElection({ roundSince: until1 })

        const loanConfig = await loan.getLoanState()
        expect(loanConfig.elector).toEqualAddress(electorAddress)
        expect(loanConfig.treasury).toEqualAddress(treasury.address)
        expect(loanConfig.borrower).toEqualAddress(borrower.address)
        expect(loanConfig.roundSince).toEqual(until1)
    })

    it('should return wallet data', async () => {
        const staker = await blockchain.treasury('staker')
        const walletAddress = await parent.getWalletAddress(staker.address)
        const wallet = blockchain.openContract(Wallet.createFromAddress(walletAddress))
        await treasury.sendDepositCoins(staker.getSender(), { value: toNano('10') + fees.depositCoinsFee })

        const [tokens, ownerAddress, parentAddress, code] = await wallet.getWalletData()
        expect(tokens).toBeGramValue('10')
        expect(ownerAddress.toString()).toEqual(staker.address.toString())
        expect(parentAddress).toEqualAddress(parent.address)
        expect(code.toBoc().toString('base64')).toEqual(walletCode.toBoc().toString('base64'))
    })

    it('should return treasury state', async () => {
        const staker = await blockchain.treasury('staker')
        await treasury.sendDepositCoins(staker.getSender(), { value: toNano('10') + fees.depositCoinsFee })

        const treasuryState = await treasury.getTreasuryState()
        expect(treasuryState.totalCoins).toBeGramValue('20') // 10 dead shares + 10 deposited
        expect(treasuryState.totalTokens).toBeGramValue('20')
        expect(treasuryState.totalStaking).toBeGramValue('0')
        expect(treasuryState.totalUnstaking).toBeGramValue('0')
        expect(treasuryState.totalBorrowersStake).toBeGramValue('0')
        expect(treasuryState.parent).toEqualAddress(parent.address)
        expect(treasuryState.participations.keys()).toHaveLength(0)
        expect(treasuryState.roundsImbalance).toEqual(255n)
        expect(treasuryState.stopped).toEqual(false)
        expect(treasuryState.loanCodes.get(0n)?.toBoc().toString('base64')).toEqual(loanCode.toBoc().toString('base64'))
        expect(treasuryState.previousRate).toBe(1_000_000_000n)
        expect(treasuryState.currentRate).toBe(1_000_000_000n)
        expect(treasuryState.halter.toString()).toEqual(halter.address.toString())
        expect(treasuryState.governor.toString()).toEqual(governor.address.toString())
        expect(treasuryState.proposedGovernor).toEqual(null)
        expect(treasuryState.governanceFee).toEqual(4096n)
        expect(treasuryState.collectionCodes.get(0n)?.toBoc().toString('base64')).toEqual(
            collectionCode.toBoc().toString('base64'),
        )
        expect(treasuryState.billCodes.get(0n)?.toBoc().toString('base64')).toEqual(billCode.toBoc().toString('base64'))
        expect(treasuryState.oldParents.size).toEqual(0)
        // Nothing has been released on a fresh treasury, so there is no window to report yet.
        expect(treasuryState.windowDuration).toEqual(0n)
        expect(treasuryState.lastSettledRound).toEqual(0n)
        expect(treasuryState.midRate).toEqual(1_000_000_000n)
        expect(treasuryState.midRound).toEqual(0n)
        expect(treasuryState.deficit).toEqual(0n)
    })

    // get_deficit was removed when get_treasury_state grew to return everything the treasury stores.
    // A removed get method is a breaking change for anything that called it -- the gauge did -- so it
    // is worth an assertion rather than an absence nobody notices until a dashboard goes blank.
    it('should no longer expose get_deficit, now that the state tuple carries it', async () => {
        const contract = await blockchain.getContract(treasury.address)
        const result = await contract.get('get_deficit').catch((e: unknown) => e)
        expect(result).toBeInstanceOf(Error)

        const treasuryState = await treasury.getTreasuryState()
        expect(treasuryState.deficit).toEqual(0n)
    })

    // get_treasury_state's tuple is ABI, and it is APPEND-ONLY: an index that means something today
    // means the same thing forever. It deliberately no longer mirrors storage order -- mid_rate and
    // mid_round are stored beside the rate pair they describe and returned last -- because storage is
    // the contract's own business while this tuple is an interface.
    //
    // The website, mcp, sdk, sdk-example and the gauge read it positionally, and DefiLlama's fee and
    // yield adapters index it at hardcoded offsets nobody here can redeploy. Beyond those it is
    // documented publicly and read through a published SDK, so it has readers nobody can enumerate:
    // the release that moved deficit, round_duration and last_settled_round into place had to be
    // coordinated with every reader anyone could name, and still broke vesting, club and dune. This
    // pins the result rather than trusting a reviewer to notice.
    it('should keep every get_treasury_state field at its established position', async () => {
        // distinct values, so that the floors and rates cannot pass this test in the wrong order. They are written
        // into storage directly. The measured rates give the pool floor at index 34, which is not stored.
        const written = await treasury.getTreasuryState()
        written.lastMeasuredRate = 628060n
        written.previousMeasuredRate = 632675n
        written.minSeatRate = 50000n
        written.minRequestStake = 800000n
        written.seatFeeRecipient = governor.address
        await blockchain.setShardAccount(
            treasury.address,
            createShardAccount({
                workchain: 0,
                address: treasury.address,
                code: treasuryCode,
                data: treasuryConfigToCell(written),
                balance: await treasury.getBalance(),
            }),
        )
        const contract = await blockchain.getContract(treasury.address)
        const stack = new TupleReader((await contract.get('get_treasury_state')).stack)

        const positions = [
            'total_coins',
            'total_tokens',
            'total_staking',
            'total_unstaking',
            'total_borrowers_stake',
            'deficit',
            'parent',
            'participations',
            'rounds_imbalance',
            'stopped',
            'instant_mint',
            'loan_codes',
            'previous_rate',
            'current_rate',
            'window_duration',
            'last_settled_round',
            'halter',
            'governor',
            'proposed_governor',
            'governance_fee',
            'borrower_fee',
            'collection_codes',
            'bill_codes',
            'old_parents',
            // Appended, though they are stored next to the rate pair. Everything above keeps the
            // position it had in the previous release, which is the property that let this change
            // ship without a single reader being updated -- DefiLlama's adapters included.
            'mid_rate',
            'mid_round',
            'reward_share',
            'total_request_fees',
            'min_efficiency', // 0 since the seat fee auction: the pool floor rate's bits, which nothing reads now
            'min_request_stake',
            'max_stake_limit', // the stored maximum stake, whole GRAM, 0 for none (was stake_cap_floor)
            'seat_fee', // 0 since the seat fee auction: the slot is the minimum seat rate's, at 33
            'seat_fee_recipient',
            'min_seat_rate',
            'pool_floor_rate',
            'last_measured_rate',
            'previous_measured_rate',
            'margin',
            'assumed_fine',
        ]
        expect(stack.remaining).toEqual(positions.length)

        // Read positionally the way an external consumer does, and check the values that are cheap to
        // identify. Anything inserted rather than appended shifts these and fails here.
        expect(stack.readBigNumber()).toBeGramValue('10') // total_coins, the dead shares alone
        expect(stack.readBigNumber()).toBeGramValue('10') // total_tokens
        expect(stack.readBigNumber()).toEqual(0n) // total_staking
        expect(stack.readBigNumber()).toEqual(0n) // total_unstaking
        expect(stack.readBigNumber()).toEqual(0n) // total_borrowers_stake
        expect(stack.readBigNumber()).toEqual(0n) // deficit
        expect(stack.readAddress()).toEqualAddress(parent.address)
        stack.readCellOpt() // participations
        expect(stack.readBigNumber()).toEqual(255n) // rounds_imbalance
        expect(stack.readBoolean()).toEqual(false) // stopped
        stack.readBoolean() // instant_mint
        stack.readCell() // loan_codes
        expect(stack.readBigNumber()).toEqual(1_000_000_000n) // previous_rate
        expect(stack.readBigNumber()).toEqual(1_000_000_000n) // current_rate
        expect(stack.readBigNumber()).toEqual(0n) // window_duration
        expect(stack.readBigNumber()).toEqual(0n) // last_settled_round
        expect(stack.readAddress().toString()).toEqual(halter.address.toString())
        expect(stack.readAddress().toString()).toEqual(governor.address.toString())
        expect(stack.readCellOpt()).toEqual(null) // proposed_governor
        expect(stack.readBigNumber()).toEqual(4096n) // governance_fee
        expect(stack.readBigNumber()).toEqual(0n) // borrower_fee
        stack.readCell() // collection_codes
        stack.readCell() // bill_codes
        stack.readCellOpt() // old_parents
        expect(stack.readBigNumber()).toEqual(1_000_000_000n) // mid_rate
        expect(stack.readBigNumber()).toEqual(0n) // mid_round
        expect(stack.readBigNumber()).toEqual(1799n) // reward_share
        expect(stack.readBigNumber()).toEqual(0n) // total_request_fees
        expect(stack.readBigNumber()).toEqual(0n) // min_efficiency: "no floor" to an old reader
        expect(stack.readBigNumber()).toEqual(800000n) // min_request_stake, whole GRAM
        expect(stack.readBigNumber()).toEqual(0n) // max_stake_limit: none stored
        expect(stack.readBigNumber()).toEqual(0n) // seat_fee: "no fee" to an old reader
        expect(stack.readAddress()).toEqualAddress(governor.address) // seat_fee_recipient
        expect(stack.readBigNumber()).toEqual(50000n) // min_seat_rate, nanoGRAM per GRAM lent
        // pool_floor_rate, nanoGRAM per GRAM lent: ceil(max(last, previous) * (65535 - reward_share) / 65535)
        expect(stack.readBigNumber()).toEqual((632675n * (65535n - 1799n) + 65534n) / 65535n)
        expect(stack.readBigNumber()).toEqual(628060n) // last_measured_rate
        expect(stack.readBigNumber()).toEqual(632675n) // previous_measured_rate
        expect(stack.readBigNumber()).toEqual(1311n) // margin, 2%
        expect(stack.readBigNumber()).toEqual(0n) // assumed_fine
        expect(stack.remaining).toEqual(0)
    })

    // The wrapper reads the 33 values (before the seat fee auction), the 35 (after it) and the new 39, so
    // that showState and the migration dry run work on both sides of the upgrade.
    it('should read the 33-value and the 39-value get_treasury_state shapes', async () => {
        const previousCode = Cell.fromBoc(readFileSync(__dirname + '/fixtures/treasury-b8a49e87-code.boc'))[0]
        expect(previousCode.hash().toString('hex').startsWith('b8a49e87')).toBe(true)
        const state = await treasury.getTreasuryState()
        const rewrite = async (code: Cell) => {
            await blockchain.setShardAccount(
                treasury.address,
                createShardAccount({
                    workchain: 0,
                    address: treasury.address,
                    code,
                    data: treasuryConfigToCell(state),
                    balance: await treasury.getBalance(),
                }),
            )
        }
        // the same storage, read by each code: the slots hold 600 and 50 GRAM under the old meaning, and
        // 600 nanoGRAM per GRAM (no longer read: index 34 comes from the measured rates) and 50 GRAM per GRAM
        // (an absurd rate, but only the reading matters) under the new one
        state.minEfficiency = 600n
        state.seatFee = toNano('50')
        // -1 makes the config writer use the old fields above for the two slots
        state.poolFloorRate = -1n
        state.minSeatRate = -1n
        state.seatFeeRecipient = governor.address
        // the old code knows none of the deposit pricing blocks: leave them out of the cell
        state.lastMeasuredRate = -1n
        state.previousMeasuredRate = -1n
        state.margin = -1n
        state.assumedFine = -1n
        await rewrite(previousCode)
        const contract = await blockchain.getContract(treasury.address)
        expect(new TupleReader((await contract.get('get_treasury_state')).stack).remaining).toEqual(33)
        const old = await treasury.getTreasuryState()
        expect([old.minEfficiency, old.seatFee, old.minSeatRate, old.poolFloorRate]).toEqual([
            600n,
            toNano('50'),
            -1n,
            -1n,
        ])
        expect(old.seatFeeRecipient).toEqualAddress(governor.address)
        expect([old.lastMeasuredRate, old.previousMeasuredRate, old.margin, old.assumedFine]).toEqual([
            -1n,
            -1n,
            -1n,
            -1n,
        ])

        await rewrite(treasuryCode)
        expect(new TupleReader((await contract.get('get_treasury_state')).stack).remaining).toEqual(39)
        const now = await treasury.getTreasuryState()
        expect([now.minEfficiency, now.seatFee, now.minSeatRate, now.poolFloorRate]).toEqual([0n, 0n, toNano('50'), 0n])
        expect(now.seatFeeRecipient).toEqualAddress(governor.address)
        expect([now.lastMeasuredRate, now.previousMeasuredRate, now.margin, now.assumedFine]).toEqual([
            0n,
            0n,
            1311n,
            0n,
        ])
        // and a state read from either writes back the same storage, once the blocks the old code
        // cannot hold are given their absent-block values
        state.lastMeasuredRate = 0n
        state.previousMeasuredRate = 0n
        state.margin = 1311n
        state.assumedFine = 0n
        // index 34 is derived from the rates now, so the stored 600 is put back by hand
        now.poolFloorRate = 600n
        expect(treasuryConfigToCell(now).hash()).toEqual(treasuryConfigToCell(state).hash())
    })

    // The live 7cc86109 layout has none of the new loan_config blocks or participation tails: the old
    // code returns 35 values, and the new code reads the same storage with the absent-block values.
    it('should read the live 7cc86109 storage with 35 values before and 39 after', async () => {
        const liveCode = Cell.fromBoc(readFileSync(__dirname + '/fixtures/treasury-live-code.boc'))[0]
        const liveData = Cell.fromBoc(readFileSync(__dirname + '/fixtures/treasury-live-state.boc'))[0]
        expect(liveCode.hash().toString('hex').startsWith('7cc86109')).toBe(true)
        const rewrite = async (code: Cell) => {
            await blockchain.setShardAccount(
                treasury.address,
                createShardAccount({
                    workchain: 0,
                    address: treasury.address,
                    code,
                    data: liveData,
                    balance: toNano('1000'),
                }),
            )
        }
        const contract = await blockchain.getContract(treasury.address)

        await rewrite(liveCode)
        expect(new TupleReader((await contract.get('get_treasury_state')).stack).remaining).toEqual(35)
        const before = await treasury.getTreasuryState()
        expect([before.lastMeasuredRate, before.previousMeasuredRate, before.margin, before.assumedFine]).toEqual([
            -1n,
            -1n,
            -1n,
            -1n,
        ])

        await rewrite(treasuryCode)
        expect(new TupleReader((await contract.get('get_treasury_state')).stack).remaining).toEqual(39)
        const after = await treasury.getTreasuryState()
        expect([after.lastMeasuredRate, after.previousMeasuredRate, after.margin, after.assumedFine]).toEqual([
            0n,
            0n,
            1311n,
            0n,
        ])
        // every other value reads as it did under the live code
        expect(after.minSeatRate).toEqual(before.minSeatRate)
        expect(after.poolFloorRate).toEqual(0n) // from the absent measured rates
        expect(after.totalCoins).toEqual(before.totalCoins)
        // the live records end at pending_take: no tail, which the contract reads as 0, 0, 0
        const participations = after.participations
        for (const key of participations.keys()) {
            expect(participations.get(key)?.rateP).toBeUndefined()
        }
        // and the live-layout config writes back byte-exact when the blocks are left out
        const asLive = {
            ...after,
            poolFloorRate: before.poolFloorRate,
            lastMeasuredRate: -1n,
            previousMeasuredRate: -1n,
            margin: -1n,
            assumedFine: -1n,
        }
        expect(treasuryConfigToCell(asLive).hash()).toEqual(liveData.hash())
    })

    it('should round-trip the deposit pricing blocks of loan_config and the participation tail', async () => {
        const state = await treasury.getTreasuryState()
        const withBlocks = {
            ...state,
            lastMeasuredRate: 700000n,
            previousMeasuredRate: 650000n,
            margin: 2000n,
            assumedFine: 123456n,
        }
        await blockchain.setShardAccount(
            treasury.address,
            createShardAccount({
                workchain: 0,
                address: treasury.address,
                code: treasuryCode,
                data: treasuryConfigToCell(withBlocks),
                balance: await treasury.getBalance(),
            }),
        )
        const read = await treasury.getTreasuryState()
        expect([read.lastMeasuredRate, read.previousMeasuredRate, read.margin, read.assumedFine]).toEqual([
            700000n,
            650000n,
            2000n,
            123456n,
        ])
        // a setter packs the config again and carries the values through
        await treasury.sendSetRewardShare(governor.getSender(), { value: '1', newRewardShare: 1800n })
        const after = await treasury.getTreasuryState()
        expect(after.rewardShare).toEqual(1800n)
        expect([after.lastMeasuredRate, after.previousMeasuredRate, after.margin, after.assumedFine]).toEqual([
            700000n,
            650000n,
            2000n,
            123456n,
        ])

        // the participation tail survives the wrapper's serialize and parse; left out, it stays absent
        const tail = { state: ParticipationState.Open, rateP: 12345n, weightW: toNano('3'), gainG: 77n }
        const cell = beginCell()
            .store((b) => {
                participationDictionaryValue.serialize(tail, b)
            })
            .endCell()
        const parsed = participationDictionaryValue.parse(cell.beginParse())
        expect([parsed.rateP, parsed.weightW, parsed.gainG]).toEqual([12345n, toNano('3'), 77n])
        const bare = beginCell()
            .store((b) => {
                participationDictionaryValue.serialize({ state: ParticipationState.Open }, b)
            })
            .endCell()
        expect(participationDictionaryValue.parse(bare.beginParse()).rateP).toBeUndefined()
    })

    // get_pending_take reads each record's pending take without unpacking it; the deposit pricing tail
    // after it must not move that read, and a record with or without the tail sums the same
    // (docs/specs/2026-12-12-deposit-price-from-recent-rewards.md).
    it('should sum the pending take of records with and without the deposit pricing tail', async () => {
        const state = await treasury.getTreasuryState()
        state.participations = Dictionary.empty(Dictionary.Keys.BigUint(32), participationDictionaryValue)
            .set(1000n, {
                state: ParticipationState.Staked,
                pendingTake: toNano('123.456'),
                rateP: 614520n,
                weightW: toNano('97000'),
                gainG: toNano('70'),
            })
            .set(2000n, { state: ParticipationState.Recovering, pendingTake: toNano('7') })
            .set(3000n, {
                state: ParticipationState.ReadyToBurn,
                pendingTake: toNano('5'),
                rateP: 1n,
                weightW: 1n,
                gainG: 1n,
            })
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
        const pending = toNano('130.456')
        expect(await treasury.getPendingTake()).toEqual({
            pendingTake: pending - (pending * 4096n) / 65535n,
            deciding: false,
        })
        const read = await treasury.getTreasuryState()
        expect(read.participations.get(1000n)).toMatchObject({
            rateP: 614520n,
            weightW: toNano('97000'),
            gainG: toNano('70'),
        })
        expect(read.participations.get(2000n)?.rateP).toBeUndefined()
    })

    it('should return wallet state', async () => {
        const staker = await blockchain.treasury('staker')
        const walletAddress = await parent.getWalletAddress(staker.address)
        const wallet = blockchain.openContract(Wallet.createFromAddress(walletAddress))
        await treasury.sendDepositCoins(staker.getSender(), { value: toNano('10') + fees.depositCoinsFee })

        const [tokens, staking, unstaking] = await wallet.getWalletState()
        expect(tokens).toBeGramValue('10')
        expect(staking.keys()).toHaveLength(0)
        expect(unstaking).toBeGramValue('0')
    })

    it('should return treasury fees', () => {
        expect(fees.requestLoanFee).toBeGreaterThan(0n)
        expect(fees.depositCoinsFee).toBeGreaterThan(0n)
        expect(fees.unstakeAllTokensFee).toBeGreaterThan(0n)

        logTreasuryFees(fees)
    })

    it('should return wallet fees', async () => {
        const staker = await blockchain.treasury('staker')
        const walletAddress = await parent.getWalletAddress(staker.address)
        const wallet = blockchain.openContract(Wallet.createFromAddress(walletAddress))
        await treasury.sendDepositCoins(staker.getSender(), { value: toNano('10') + fees.depositCoinsFee })

        const walletFees = await wallet.getWalletFees()
        expect(walletFees.sendTokensFee).toBeGreaterThan(0n)
        expect(walletFees.unstakeTokensFee).toBeGreaterThan(0n)
        expect(walletFees.upgradeWalletFee).toBeGreaterThan(0n)
        expect(walletFees.walletStorageFee).toBeGreaterThan(0n)

        logWalletFees(walletFees)
    })

    it('should return max burnable tokens', async () => {
        const staker = await blockchain.treasury('staker')
        await treasury.sendDepositCoins(staker.getSender(), { value: toNano('10') + fees.depositCoinsFee })

        const maxBurnableTokens = await treasury.getMaxBurnableTokens()
        expect(maxBurnableTokens).toBeBetween(toNano('10') - 5n, '10')
    })

    it('should return surplus', async () => {
        const staker = await blockchain.treasury('staker')
        await treasury.sendDepositCoins(staker.getSender(), { value: toNano('10') + fees.depositCoinsFee })

        const surplus = await treasury.getSurplus()
        expect(surplus).toBeBetween(-5n, 5n)
    })

    it('should return metadata for SBTs', async () => {
        const staker = await blockchain.treasury('staker')
        const walletAddress = await parent.getWalletAddress(staker.address)
        const wallet = blockchain.openContract(Wallet.createFromAddress(walletAddress))
        await treasury.sendDepositCoins(staker.getSender(), { value: toNano('10') + fees.depositCoinsFee })
        const walletFees = await wallet.getWalletFees()

        const roundSince = 1n
        const fakeState1 = await treasury.getTreasuryState()
        fakeState1.participations.set(roundSince, { state: ParticipationState.Staked })
        const fakeData1 = treasuryConfigToCell(fakeState1)
        await blockchain.setShardAccount(
            treasury.address,
            createShardAccount({
                workchain: 0,
                address: treasury.address,
                code: treasuryCode,
                data: fakeData1,
                balance: toNano('10'),
            }),
        )
        const collectionAddress = await treasury.getCollectionAddress(roundSince)
        const collection = blockchain.openContract(Collection.createFromAddress(collectionAddress))
        const billAddress1 = await treasury.getBillAddress(roundSince, 0n)
        const bill1 = blockchain.openContract(Bill.createFromAddress(billAddress1))
        const billAddress2 = await treasury.getBillAddress(roundSince, 1n)
        const bill2 = blockchain.openContract(Bill.createFromAddress(billAddress2))

        await wallet.sendUnstakeTokens(staker.getSender(), { value: walletFees.unstakeTokensFee, tokens: '7.123456' })
        // A deposit no longer mints a bill, but a stake bill minted before instant minting became the only
        // mode still renders: mint one the way the treasury used to, from the treasury's address.
        await collection.sendMessage(blockchain.sender(treasury.address), {
            value: '0.2',
            body: beginCell()
                .storeUint(op.mintBill, 32)
                .storeUint(0, 64)
                .storeCoins(toNano('5'))
                .storeBit(false)
                .storeAddress(staker.address)
                .storeAddress(parent.address)
                .storeCoins(0n)
                .endCell(),
        })

        const [nextItemIndex, metadata, treasuryAddress] = await collection.getCollectionData()
        expect(nextItemIndex).toEqual(2n)
        expect(metadata.size).toEqual(3)
        expect(metadata.get(toMetadataKey('name'))).toEqual('Hipo Payout 1')
        expect(metadata.get(toMetadataKey('description'))).toEqual('For validation round starting at Unix time 1')
        expect(metadata.get(toMetadataKey('image'))).toEqual('https://hipo.finance/collection.jpg')
        expect(treasuryAddress).toEqualAddress(treasury.address)

        const nftAddress1 = await collection.getNftAddressByIndex(0n)
        const nftAddress2 = await collection.getNftAddressByIndex(1n)
        expect(nftAddress1).toEqualAddress(billAddress1)
        expect(nftAddress2).toEqualAddress(billAddress2)

        const [initialized1, index1, collectionAddress1, ownerAddress1, billMetadataCell1] = await bill1.getNftData()
        const billMetadata1 = Dictionary.load(
            Dictionary.Keys.BigUint(256),
            metadataDictionaryValue,
            billMetadataCell1.beginParse().skip(8),
        )
        expect(initialized1).toEqual(true)
        expect(index1).toEqual(0n)
        expect(collectionAddress1).toEqualAddress(collection.address)
        expect(ownerAddress1).toEqualAddress(staker.address)
        expect(billMetadata1.size).toEqual(3)
        expect(billMetadata1.get(toMetadataKey('name'))).toEqual('Hipo Receipt #0')
        expect(billMetadata1.get(toMetadataKey('description'))).toEqual('Unstake 7.123456000 hGRAM')
        expect(billMetadata1.get(toMetadataKey('image'))).toEqual('https://hipo.finance/unstaking.jpg')

        const [initialized2, index2, collectionAddress2, ownerAddress2, billMetadataCell2] = await bill2.getNftData()
        const billMetadata2 = Dictionary.load(
            Dictionary.Keys.BigUint(256),
            metadataDictionaryValue,
            billMetadataCell2.beginParse().skip(8),
        )
        expect(initialized2).toEqual(true)
        expect(index2).toEqual(1n)
        expect(collectionAddress2).toEqualAddress(collection.address)
        expect(ownerAddress2).toEqualAddress(staker.address)
        expect(billMetadata2.size).toEqual(3)
        expect(billMetadata2.get(toMetadataKey('name'))).toEqual('Hipo Receipt #1')
        expect(billMetadata2.get(toMetadataKey('description'))).toEqual('Stake 5.000000000 GRAM')
        expect(billMetadata2.get(toMetadataKey('image'))).toEqual('https://hipo.finance/staking.jpg')

        const nftContent1 = await collection.getNftContent(0n, billMetadataCell1)
        expect(nftContent1.size).toEqual(3)
        expect(nftContent1.get(toMetadataKey('name'))).toEqual('Hipo Receipt #0')
        expect(nftContent1.get(toMetadataKey('description'))).toEqual('Unstake 7.123456000 hGRAM')
        expect(nftContent1.get(toMetadataKey('image'))).toEqual('https://hipo.finance/unstaking.jpg')

        const nftContent2 = await collection.getNftContent(1n, billMetadataCell2)
        expect(nftContent2.size).toEqual(3)
        expect(nftContent2.get(toMetadataKey('name'))).toEqual('Hipo Receipt #1')
        expect(nftContent2.get(toMetadataKey('description'))).toEqual('Stake 5.000000000 GRAM')
        expect(nftContent2.get(toMetadataKey('image'))).toEqual('https://hipo.finance/staking.jpg')

        const authorityAddress1 = await bill1.getAuthorityAddress()
        expect(authorityAddress1).toEqualAddress(collection.address)

        const authorityAddress2 = await bill2.getAuthorityAddress()
        expect(authorityAddress2).toEqualAddress(collection.address)

        const revokedTime1 = await bill1.getRevokedTime()
        expect(revokedTime1).toEqual(0n)

        const revokedTime2 = await bill2.getRevokedTime()
        expect(revokedTime2).toEqual(0n)

        const result1 = await bill1.sendDestroy(governor.getSender(), { value: '0.1' })
        expect(result1.transactions).toHaveTransaction({
            from: governor.address,
            to: bill1.address,
            value: toNano('0.1'),
            body: bodyOp(op.destroy),
            success: false,
            exitCode: err.accessDenied,
        })
        expect(result1.transactions).toHaveLength(3)

        const result2 = await bill1.sendDestroy(staker.getSender(), { value: '0.1' })
        expect(result2.transactions).toHaveTransaction({
            from: staker.address,
            to: bill1.address,
            value: toNano('0.1'),
            body: bodyOp(op.destroy),
            success: false,
            exitCode: err.accessDenied,
        })
        expect(result2.transactions).toHaveLength(3)

        const fakeState2 = await treasury.getTreasuryState()
        fakeState2.participations.set(roundSince, { state: ParticipationState.Burning })
        const fakeData2 = treasuryConfigToCell(fakeState2)
        await blockchain.setShardAccount(
            treasury.address,
            createShardAccount({
                workchain: 0,
                address: treasury.address,
                code: treasuryCode,
                data: fakeData2,
                balance: toNano('10'),
            }),
        )

        await treasury.sendRetryBurnAll(governor.getSender(), { value: '0.1', roundSince })

        const result3 = await bill1.sendDestroy(staker.getSender(), { value: '0.1' })
        expect(result3.transactions).toHaveTransaction({
            from: staker.address,
            to: bill1.address,
            value: toNano('0.1'),
            body: bodyOp(op.destroy),
            success: true,
            outMessagesCount: 1,
        })
        expect(result3.transactions).toHaveTransaction({
            from: bill1.address,
            to: staker.address,
            value: between('0', '0.1'),
            body: bodyOp(op.gasExcess),
            success: true,
            outMessagesCount: 0,
        })
        expect(result3.transactions).toHaveLength(3)

        const revokedTime1After = await bill1.getRevokedTime()
        expect(revokedTime1After).toBeGreaterThan(0n)

        const revokedTime2After = await bill2.getRevokedTime()
        expect(revokedTime2After).toBeGreaterThan(0n)

        const [initializedA1, indexA1, collectionAddressA1, ownerAddressA1, billMetadataCellA1] =
            await bill1.getNftData()
        const billMetadataA1 = Dictionary.load(
            Dictionary.Keys.BigUint(256),
            metadataDictionaryValue,
            billMetadataCellA1.beginParse().skip(8),
        )
        expect(initializedA1).toEqual(true)
        expect(indexA1).toEqual(0n)
        expect(collectionAddressA1).toEqualAddress(collection.address)
        expect(ownerAddressA1).toBeNull()
        expect(billMetadataA1.size).toEqual(4)
        expect(billMetadataA1.get(toMetadataKey('name'))).toEqual('Hipo Receipt #0')
        expect(billMetadataA1.get(toMetadataKey('description'))).toEqual('Unstake 7.123456000 hGRAM')
        expect(billMetadataA1.get(toMetadataKey('image'))).toEqual('https://hipo.finance/unstaking.jpg')
        expect(billMetadataA1.get(toMetadataKey('render_type'))).toEqual('hidden')

        const [initializedA2, indexA2, collectionAddressA2, ownerAddressA2, billMetadataCellA2] =
            await bill2.getNftData()
        const billMetadataA2 = Dictionary.load(
            Dictionary.Keys.BigUint(256),
            metadataDictionaryValue,
            billMetadataCellA2.beginParse().skip(8),
        )
        expect(initializedA2).toEqual(true)
        expect(indexA2).toEqual(1n)
        expect(collectionAddressA2).toEqualAddress(collection.address)
        expect(ownerAddressA2).toEqualAddress(staker.address)
        expect(billMetadataA2.size).toEqual(4)
        expect(billMetadataA2.get(toMetadataKey('name'))).toEqual('Hipo Receipt #1')
        expect(billMetadataA2.get(toMetadataKey('description'))).toEqual('Stake 5.000000000 GRAM')
        expect(billMetadataA2.get(toMetadataKey('image'))).toEqual('https://hipo.finance/staking.jpg')
        expect(billMetadataA2.get(toMetadataKey('render_type'))).toEqual('hidden')

        const fakeState3 = await treasury.getTreasuryState()
        fakeState3.participations.set(roundSince, { state: ParticipationState.Burning })
        const fakeData3 = treasuryConfigToCell(fakeState3)
        await blockchain.setShardAccount(
            treasury.address,
            createShardAccount({
                workchain: 0,
                address: treasury.address,
                code: treasuryCode,
                data: fakeData3,
                balance: toNano('10'),
            }),
        )

        const result4 = await treasury.sendRetryBurnAll(governor.getSender(), { value: '0.1', roundSince })
        expect(result4.transactions).toHaveTransaction({
            from: collection.address,
            to: bill1.address,
            value: between('0', '0.1'),
            body: bodyOp(op.burnBill),
            success: false,
            exitCode: err.stopped,
        })
        expect(result4.transactions).toHaveLength(4)
    })
})
