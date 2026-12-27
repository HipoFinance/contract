import { compile } from '@ton/blueprint'
import { Blockchain, SandboxContract, SendMessageResult, TreasuryContract, createShardAccount } from '@ton/sandbox'
import { Address, Cell, Dictionary, beginCell, toNano } from '@ton/core'
import { bodyOp, createVset, emptyNewStakeMsg, logTotalFees, revisionFee, setConfig, updateFeeConfig } from './helper'
import { config, op } from '../wrappers/common'
import {
    Treasury,
    TreasuryFees,
    emptyDictionaryValue,
    participationDictionaryValue,
    treasuryConfigToCell,
} from '../wrappers/Treasury'
import { Parent } from '../wrappers/Parent'
import { UnstakeMode, Wallet } from '../wrappers/Wallet'
import { buildBlockchainLibraries, exportLibCode } from '../wrappers/Librarian'

describe('Request fees', () => {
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
    let treasury: SandboxContract<Treasury>
    let parent: SandboxContract<Parent>
    let fees: TreasuryFees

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
                    // 40%, which is what every bid in this file asked for before the share became the
                    // protocol's. Kept so the settlement figures these tests assert stay the ones they
                    // were written against; the tests that care about the share set it themselves.
                    rewardShare: 26214n,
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
    })

    // A borrower's request_loan attaches collateral AND a fee. The collateral is tracked as
    // total_borrowers_stake and held back from instant unstakes; the fee used to be untracked balance
    // that an instant unstake could legally spend, even though process_loan_requests and
    // recover_stakes were about to send it to the masterchain. total_request_fees is that money.
    // See docs/specs/2026-09-20-prepaid-request-fees.md.

    async function openRound() {
        const times = await treasury.getTimes()
        const electedFor = times.nextRoundSince - times.currentRoundSince
        const since = BigInt(Math.floor(Date.now() / 1000))
        const until = since + electedFor
        setConfig(blockchain, config.currentValidators, createVset(since, until))
        return { times, electedFor, until }
    }

    // Move the validator set forward so that now() has passed participate_since for the round bid
    // above, which is what participate_in_election checks before accept_message.
    function openElection(times: Awaited<ReturnType<Treasury['getTimes']>>, electedFor: bigint, elected: boolean) {
        const since = BigInt(Math.floor(Date.now() / 1000)) - times.participateSince + times.currentRoundSince
        const until = since + electedFor
        setConfig(blockchain, config.currentValidators, createVset(since, until))
        setConfig(blockchain, config.nextValidators, elected ? createVset(until, until + electedFor) : null)
    }

    async function bid(borrower: SandboxContract<TreasuryContract>, until: bigint, minPayment: string) {
        return treasury.sendRequestLoanV2(borrower.getSender(), {
            value: toNano('101') + toNano(minPayment) + fees.requestLoanFee,
            roundSince: until,
            loanAmount: '300000',
            seatFee: minPayment,
            maxStake: '0',
            newStakeMsg: emptyNewStakeMsg,
        })
    }

    it('should count one fee per standing request, not one per message', async () => {
        const { until } = await openRound()
        const borrower = await blockchain.treasury('borrower')

        expect((await treasury.getTreasuryState()).totalRequestFees).toBeGramValue('0')

        await bid(borrower, until, '50')
        expect((await treasury.getTreasuryState()).totalRequestFees).toEqual(fees.requestLoanFee)

        // A re-bid keeps the same slot and the fee that slot holds. The counter follows `size`, so it does
        // not move: what a re-bid pays is for its own gas, and none of it is held for the loan.
        await bid(borrower, until, '60')
        expect((await treasury.getTreasuryState()).totalRequestFees).toEqual(fees.requestLoanFee)

        // A second borrower is a second slot.
        const other = await blockchain.treasury('other')
        await bid(other, until, '70')
        expect((await treasury.getTreasuryState()).totalRequestFees).toEqual(2n * fees.requestLoanFee)
    })

    it('should hold the request fees back from an instant unstake', async () => {
        const staker = await blockchain.treasury('staker')
        await treasury.sendDepositCoins(staker.getSender(), { value: toNano('100') + fees.depositCoinsFee })

        const { until } = await openRound()
        const borrower = await blockchain.treasury('borrower')
        await bid(borrower, until, '50')

        // The rule the contract applies, asserted against the contract's own numbers. Before this
        // change the last term was missing, and that GRAM -- already paid for proxy_new_stake and
        // proxy_recover_stake -- was offered to whoever unstaked first.
        const balance = await treasury.getBalance()
        const state = await treasury.getTreasuryState()
        expect(state.totalRequestFees).toEqual(fees.requestLoanFee)
        const available = balance - toNano('10') - state.totalBorrowersStake - state.totalRequestFees
        const burnable = await treasury.getMaxBurnableTokens()
        expect(burnable).toEqual((available * state.totalTokens) / state.totalCoins)

        // And the handler agrees with the getter: one nano past what it offers is rolled back.
        const walletAddress = await parent.getWalletAddress(staker.address)
        const wallet = blockchain.openContract(Wallet.createFromAddress(walletAddress))
        const walletFees = await wallet.getWalletFees()
        const tooMuch = await wallet.sendUnstakeTokens(staker.getSender(), {
            value: walletFees.unstakeTokensFee,
            tokens: burnable + 1n,
            mode: UnstakeMode.Instant,
        })
        expect(tooMuch.transactions).toHaveTransaction({
            from: treasury.address,
            body: bodyOp(op.proxyRollbackUnstake),
            success: true,
        })
    })

    it('should release a fee when its request is rejected, clamping if the fee price rose', async () => {
        const staker = await blockchain.treasury('staker')
        await treasury.sendDepositCoins(staker.getSender(), { value: toNano('700000') + fees.depositCoinsFee })

        const { times, electedFor, until } = await openRound()
        const borrower = await blockchain.treasury('borrower')
        await bid(borrower, until, '50')
        expect((await treasury.getTreasuryState()).totalRequestFees).toEqual(fees.requestLoanFee)

        // Make gas ten times dearer after the request was made, so the release computes a LARGER fee
        // than the one counted in. Without the clamp the counter goes negative and store_coins aborts
        // process_loan_requests -- stranding the round this change exists to protect.
        const dearer = beginCell()
            .storeUint(0xd1, 8)
            .storeUint(100, 64)
            .storeUint(66670, 64)
            .storeUint(0xde, 8)
            .storeUint(43690670, 64)
            .storeUint(1000000, 64)
            .storeUint(1000000, 64)
            .storeUint(10000, 64)
            .storeUint(10000000, 64)
            .storeUint(100000000, 64)
            .storeUint(1000000000, 64)
            .endCell()
        setConfig(blockchain, config.gasPrices, dearer)
        expect((await treasury.getTreasuryFees(0n)).requestLoanFee).toBeGreaterThan(fees.requestLoanFee)

        // next_validators being set makes distribute reject every request rather than lend.
        openElection(times, electedFor, true)
        const result = await treasury.sendParticipateInElection({ roundSince: until })

        expect(result.transactions).toHaveTransaction({
            from: treasury.address,
            to: borrower.address,
            body: bodyOp(op.requestRejected),
            success: true,
        })
        const failed = result.transactions.filter((t) => {
            const d = t.description
            return d.type === 'generic' && d.computePhase.type === 'vm' && !d.computePhase.success
        })
        expect(failed).toHaveLength(0)
        expect((await treasury.getTreasuryState()).totalRequestFees).toBeGramValue('0')
    })

    it('should leave a residue when the fee price falls, never an under-reserve', async () => {
        // The counter is a number of GRAM, added at the price of the day and released at the price of
        // the day it is released. The two directions are not symmetric and both are acceptable, but
        // only because of which way each one errs:
        //
        //   price ROSE  -> releases exceed adds, the counter empties early, and the requests still
        //                  standing are unreserved -- which is exactly today's behaviour, no worse.
        //   price FELL  -> releases fall short, and a residue survives with no requests behind it.
        //                  That over-reserves, shrinking instant-unstake headroom by a few GRAM.
        //
        // Pinned here so that a future change which makes the counter exact is a decision rather than
        // a surprise. Fixing it properly needs a per-request fee, and the request cell has no room.
        const staker = await blockchain.treasury('staker')
        await treasury.sendDepositCoins(staker.getSender(), { value: toNano('700000') + fees.depositCoinsFee })

        const { times, electedFor, until } = await openRound()
        const borrower = await blockchain.treasury('borrower')
        await bid(borrower, until, '50')
        expect((await treasury.getTreasuryState()).totalRequestFees).toEqual(fees.requestLoanFee)

        const cheaper = beginCell()
            .storeUint(0xd1, 8)
            .storeUint(100, 64)
            .storeUint(667, 64)
            .storeUint(0xde, 8)
            .storeUint(436907, 64)
            .storeUint(1000000, 64)
            .storeUint(1000000, 64)
            .storeUint(10000, 64)
            .storeUint(10000000, 64)
            .storeUint(100000000, 64)
            .storeUint(1000000000, 64)
            .endCell()
        setConfig(blockchain, config.gasPrices, cheaper)
        const cheapFee = (await treasury.getTreasuryFees(0n)).requestLoanFee
        expect(cheapFee).toBeLessThan(fees.requestLoanFee)

        openElection(times, electedFor, true)
        await treasury.sendParticipateInElection({ roundSince: until })

        // The request is gone and the counter is not zero: it kept the difference between the two
        // prices. Over-reserved, which costs a little instant-unstake headroom and nothing else.
        const after = await treasury.getTreasuryState()
        expect(after.participations.size).toEqual(0)
        expect(after.totalRequestFees).toEqual(fees.requestLoanFee - cheapFee)
        expect(after.totalRequestFees).toBeGreaterThan(0n)
    })

    it('should never offer a negative maximum when a round has spent part of its fees', async () => {
        // total_request_fees counts a request's whole fee until recover_stake_result, but
        // process_loan_requests has already sent proxy_new_stake_fee out of it. So mid-round the
        // counter legitimately exceeds what is left on the balance, and the subtraction goes below
        // zero -- which it could not before this counter existed, because every other term was money
        // guaranteed to still be there. Unclamped, the dApp is handed a negative maximum.
        const state = await treasury.getTreasuryState()
        state.totalRequestFees = toNano('5')
        await blockchain.setShardAccount(
            treasury.address,
            createShardAccount({
                workchain: 0,
                address: treasury.address,
                code: treasuryCode,
                data: treasuryConfigToCell(state),
                balance: toNano('11'), // 10 storage floor + 1, against 5 of counted fees
            }),
        )
        expect(await treasury.getMaxBurnableTokens()).toEqual(0n)
    })

    // A borrower pays the request fee once. A revision pays its own gas, plus a share of the request fee for the
    // seconds it adds to the close. See docs/specs/2026-12-26-revision-fee-and-firm-rates.md.
    describe('revisions', () => {
        const loan = toNano('400000')
        const oneMillion = 1_000_000n
        // the seat fee on `loan` at a rate in GRAM per million
        const seatFeeAt = (rate: bigint) => (loan * rate) / oneMillion

        // Pins the clock and returns the round's start and its base close.
        async function openAuction() {
            blockchain.now = Math.floor(Date.now() / 1000)
            const { times, electedFor, until } = await openRound()
            const since = until - electedFor
            setConfig(blockchain, config.currentValidators, createVset(since, until))
            const participateSince = Number((await treasury.getTimes()).participateSince)
            const baseClose = participateSince - 14400
            expect(baseClose - 5000).toBeGreaterThan(blockchain.now)
            return { times, electedFor, until, participateSince, baseClose }
        }

        async function send(name: string, until: bigint, seatFee: bigint, value: bigint, at: number) {
            blockchain.now = at
            const borrower = await blockchain.treasury(name)
            const result = await treasury.sendRequestLoanV2(borrower.getSender(), {
                value,
                roundSince: until,
                loanAmount: loan,
                seatFee,
                maxStake: 0n,
                newStakeMsg: emptyNewStakeMsg,
            })
            expect(result.transactions).toHaveTransaction({
                from: borrower.address,
                to: treasury.address,
                body: bodyOp(op.requestLoanV2),
                success: true,
            })
            return { borrower, result }
        }

        const collateralOf = async (until: bigint, borrower: Address) =>
            (await treasury.getLoanRequest(until, borrower)).stakeAmount

        async function surplus() {
            const state = await treasury.getTreasuryState()
            return (await treasury.getBalance()) - state.totalBorrowersStake - state.totalRequestFees
        }

        function computeFee(result: SendMessageResult, from: Address) {
            const tx = result.transactions.find(
                (t) => t.inMessage?.info.type === 'internal' && t.inMessage.info.src.equals(from),
            )
            const phase = tx?.description.type === 'generic' ? tx.description.computePhase : undefined
            if (phase?.type !== 'vm') throw new Error('no compute phase')
            return phase.gasFees
        }

        it('should take the whole request fee from a new bid, before the last 15 minutes and in them', async () => {
            const { until, baseClose } = await openAuction()
            const value = toNano('1500') + 7n
            let standing = 0n
            for (const [name, at] of [
                ['first', baseClose - 1000],
                ['second', baseClose - 901],
                ['third', baseClose - 900],
                ['fourth', baseClose - 1], // moves the close by 899 seconds
            ] as const) {
                const { borrower } = await send(name, until, seatFeeAt(100n), value, at)
                expect(await collateralOf(until, borrower.address)).toEqual(value - fees.requestLoanFee)
                standing += 1n
                const state = await treasury.getTreasuryState()
                expect(state.totalRequestFees).toEqual(standing * fees.requestLoanFee)
                expect(state.totalBorrowersStake).toEqual(standing * (value - fees.requestLoanFee))
            }
        })

        it('should take only its gas from a revision before the last 15 minutes', async () => {
            const { until, baseClose } = await openAuction()
            const { borrower } = await send('borrower', until, seatFeeAt(100n), toNano('1500'), baseClose - 2000)
            let collateral = await collateralOf(until, borrower.address)
            const gasOnly = revisionFee(fees.requestLoanFee, 0)
            expect(gasOnly).toBeBetween(toNano('0.019'), toNano('0.021'))
            // the whole request fee as before, a small value, and less than the fee: the collateral pays the rest
            for (const [index, value] of [fees.requestLoanFee, toNano('0.03'), gasOnly - 1n].entries()) {
                await send('borrower', until, seatFeeAt(100n), value, baseClose - 1000 + index)
                collateral += value - gasOnly
                expect(await collateralOf(until, borrower.address)).toEqual(collateral)
                const state = await treasury.getTreasuryState()
                expect(state.totalBorrowersStake).toEqual(collateral)
                expect(state.totalRequestFees).toEqual(fees.requestLoanFee)
            }
        })

        it('should charge a revision for the seconds it adds to the close, rounded up', async () => {
            const { until, electedFor, baseClose } = await openAuction()
            const { borrower } = await send('borrower', until, seatFeeAt(100n), toNano('1500'), baseClose - 2000)
            const before = await collateralOf(until, borrower.address)
            const book = blockchain.snapshot()
            const value = toNano('1')
            for (const added of [0, 1, 450, 899]) {
                await blockchain.loadFrom(book)
                setConfig(blockchain, config.currentValidators, createVset(until - electedFor, until))
                const { result } = await send('borrower', until, seatFeeAt(101n), value, baseClose - 900 + added)
                expect((await treasury.getAuctionClose(until)).close).toEqual(BigInt(baseClose + added))
                const paid = value - ((await collateralOf(until, borrower.address)) - before)
                expect(paid).toEqual(revisionFee(fees.requestLoanFee, added))
                expect(paid).toBeLessThan(fees.requestLoanFee)
                expect(paid).toBeGreaterThan(computeFee(result, borrower.address))
                expect((await treasury.getTreasuryState()).totalRequestFees).toEqual(fees.requestLoanFee)
            }
            // rounded up: one second costs at least its exact share of the rest of the request fee
            const rest = fees.requestLoanFee - revisionFee(fees.requestLoanFee, 0)
            expect(rest % 900n).not.toEqual(0n)
            const oneSecond = revisionFee(fees.requestLoanFee, 1) - revisionFee(fees.requestLoanFee, 0)
            expect(oneSecond).toEqual(rest / 900n + 1n)
        })

        it('should not let the surplus fall over 50 revisions', async () => {
            const { until, baseClose } = await openAuction()
            for (let i = 0; i < 6; i++) {
                await send('rival' + String(i), until, seatFeeAt(60n + BigInt(i)), toNano('1500'), baseClose - 4000)
            }
            const { borrower } = await send('borrower', until, seatFeeAt(50n), toNano('1500'), baseClose - 4000)
            let last = await surplus()
            for (let i = 1; i <= 50; i++) {
                // the first 25 before the last 15 minutes, the others in them
                const at = i <= 25 ? baseClose - 3000 + i * 10 : baseClose - 900 + i * 10
                const seatFee = seatFeeAt(50n + BigInt(i))
                const { result } = await send('borrower', until, seatFee, toNano('0.03'), at)
                expect(computeFee(result, borrower.address)).toBeLessThan(revisionFee(fees.requestLoanFee, 0))
                const now = await surplus()
                expect(now).toBeGreaterThan(last)
                last = now
            }
            expect((await treasury.getTreasuryState()).totalRequestFees).toEqual(7n * fees.requestLoanFee)
        })

        // A first bid and three revisions, one of them in the last 15 minutes.
        async function bidAndRevise(until: bigint, baseClose: number) {
            const values = [toNano('1500'), fees.requestLoanFee, toNano('3'), toNano('1')]
            const { borrower } = await send('borrower', until, seatFeeAt(50n), values[0], baseClose - 2000)
            await send('borrower', until, seatFeeAt(50n), values[1], baseClose - 1500)
            await send('borrower', until, seatFeeAt(55n), values[2], baseClose - 1400)
            await send('borrower', until, seatFeeAt(56n), values[3], baseClose - 600)
            const expected =
                values.reduce((sum, value) => sum + value) -
                fees.requestLoanFee -
                2n * revisionFee(fees.requestLoanFee, 0) -
                revisionFee(fees.requestLoanFee, 300)
            expect(await collateralOf(until, borrower.address)).toEqual(expected)
            return { borrower, expected }
        }

        it('should give an evicted request all its collateral back, with what its revisions added', async () => {
            const { until, baseClose } = await openAuction()
            const { borrower, expected } = await bidAndRevise(until, baseClose)
            setConfig(
                blockchain,
                config.validators,
                beginCell().storeUint(1, 16).storeUint(1, 16).storeUint(1, 16).endCell(),
            )
            const { result } = await send('higher', until, seatFeeAt(70n), toNano('1500'), baseClose - 500)
            expect(result.transactions).toHaveTransaction({
                from: treasury.address,
                to: borrower.address,
                body: bodyOp(op.requestRejected),
                value: expected,
                success: true,
            })
            const state = await treasury.getTreasuryState()
            expect(state.totalBorrowersStake).toEqual(toNano('1500') - fees.requestLoanFee)
            expect(state.totalRequestFees).toEqual(fees.requestLoanFee)
        })

        it('should give a refused request all its collateral back, with what its revisions added', async () => {
            const { until, electedFor, participateSince, baseClose } = await openAuction()
            const { borrower, expected } = await bidAndRevise(until, baseClose)
            // nothing is staked in the pool, so decide has nothing to lend and refuses the request
            blockchain.now = participateSince
            setConfig(blockchain, config.currentValidators, createVset(until - electedFor, until))
            setConfig(blockchain, config.nextValidators, null)
            const result = await treasury.sendParticipateInElection({ roundSince: until })
            expect(result.transactions).toHaveTransaction({
                from: treasury.address,
                to: borrower.address,
                body: bodyOp(op.requestRejected),
                value: expected,
                success: true,
            })
            const state = await treasury.getTreasuryState()
            expect(state.totalBorrowersStake).toEqual(0n)
            expect(state.totalRequestFees).toEqual(0n)
        })
    })
})
