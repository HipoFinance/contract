import { compile } from '@ton/blueprint'
import { compileFunc } from '@ton-community/func-js'
import { Blockchain, SendMessageResult, createShardAccount } from '@ton/sandbox'
import '@ton/test-utils'
import { Address, Cell, Slice, beginCell, toNano } from '@ton/core'
import { readFileSync } from 'fs'
import { bodyOp, createVset, setConfig } from './helper'
import { config, op } from '../wrappers/common'
import { ParticipationState, Treasury, treasuryConfigToCell } from '../wrappers/Treasury'
import { dryRunUpgrade, formatDryRun } from '../wrappers/migrationDryRun'
import { makePalette } from '../wrappers/colors'

// The live treasury account captured from mainnet on 2026-12-10 08:15 UTC (last transaction lt
// 122183253000014): its code as deployed (the flat seat fee release, b8a49e87...), and its storage cell
// exactly as it stands, with two rounds owing: one held, one validating, and none open for bids.
//
// This release is the seat fee auction. The storage layout does not change; three slots change meaning,
// so the SeatAuction migrator refunds every standing bid and writes the two starting rates (pool floor
// 585,938 and minimum seat rate 50,000 nanoGRAM per GRAM lent) into the loan config.
// StripSeatAuction is its reverse, kept ready for a rollback to b8a49e87.
//
// Only the migration being released is exercised here, against the state it will actually migrate. The
// migration runs as a `migrate_code` cell carried inside the upgrade message: upgrade_code installs the
// new code, the treasury blesses the migrator and executes it once, and then the template's own
// load_data() + governor check prove the result is readable and still ours. Nothing one-off is ever
// stored on chain and the released hash stays the hash of the plain contract. Both migrators refuse to
// run from one hour before the base close of the next round, so the tests pin the clock and config 34
// around the capture. Refunds and the other two guards are tested on built states in
// tests/SeatAuctionUpgrade.spec.ts; the live capture holds no open bid.
const treasuryAddress = Address.parse('EQCLyZHP4Xe8fpchQz76O-_RmUhaVc_9BAoGyJrwJrcbz2eZ')

// The id the treasury enters a migrator at, matching `run_migrator` in treasury.fc.
const migrateMethodId = 0x6d67

// The capture's clock, and config 34 as it stood: the round validating since 07:04:40 UTC, which ends at
// the next round's start. The migrator's window closes at participate_since - 4 h - 1 h of that round.
const captureTime = 1796890500
const currentRoundSince = 1796886280n
const electedFor = 65536n
const electionsEndBefore = 8192n
const nextRoundSince = currentRoundSince + electedFor
const guardTime = Number(nextRoundSince - electionsEndBefore - 900n - 14400n - 3600n)

describe('Treasury Migration', () => {
    let treasuryCode: Cell
    let seatAuctionCode: Cell
    let stripSeatAuctionCode: Cell
    let mainnetCode: Cell
    let mainnetData: Cell

    beforeAll(async () => {
        treasuryCode = await compile('Treasury')
        seatAuctionCode = await compile('upgrade-code-test/SeatAuction')
        stripSeatAuctionCode = await compile('upgrade-code-test/StripSeatAuction')
        mainnetCode = Cell.fromBoc(readFileSync(__dirname + '/fixtures/treasury-live-code.boc'))[0]
        mainnetData = Cell.fromBoc(readFileSync(__dirname + '/fixtures/treasury-live-state.boc'))[0]
        expect(mainnetCode.hash().toString('hex').startsWith('b8a49e87')).toBe(true)
    })

    // The extension, the same on both sides of this release.
    function parseExtension(data: Cell) {
        const ext = data.refs[data.refs.length - 1].beginParse()
        const parsed = {
            previousRate: ext.loadCoins(),
            currentRate: ext.loadCoins(),
            windowDuration: ext.loadUint(32),
            lastSettledRound: ext.loadUint(32),
            midRate: ext.loadCoins(),
            midRound: ext.loadUint(32),
            halter: ext.loadAddress(),
            governor: ext.loadAddress(),
            proposedGovernor: ext.loadMaybeRef(),
            collectionCodes: ext.loadRef(),
            billCodes: ext.loadRef(),
            oldParents: ext.loadMaybeRef(),
        }
        ext.endParse()
        return parsed
    }

    async function readStorage(blockchain: Blockchain, address: Address): Promise<Cell> {
        const contract = await blockchain.getContract(address)
        const state = contract.account.account?.storage.state
        if (state?.type !== 'active' || state.state.data == null) {
            throw new Error('treasury account is not active')
        }
        return state.state.data
    }

    async function readCodeHash(blockchain: Blockchain, address: Address): Promise<string> {
        const contract = await blockchain.getContract(address)
        const state = contract.account.account?.storage.state
        if (state?.type !== 'active') throw new Error('treasury account is not active')
        return state.state.code?.hash().toString('hex') ?? 'none'
    }

    // The live account on a chain whose clock and config 34 are as at the capture.
    async function stand(data: Cell = mainnetData, balance: bigint = toNano('100'), at: number = captureTime) {
        const blockchain = await Blockchain.create()
        blockchain.now = at
        setConfig(blockchain, config.currentValidators, createVset(currentRoundSince, nextRoundSince))
        await blockchain.setShardAccount(
            treasuryAddress,
            createShardAccount({
                workchain: 0,
                address: treasuryAddress,
                code: mainnetCode,
                data,
                balance,
            }),
        )
        const treasury = blockchain.openContract(Treasury.createFromAddress(treasuryAddress))
        // The governor lives in the extension cell, so take it from the live state rather than
        // hardcoding it; the upgrade is access-checked against exactly this address.
        const governor = parseExtension(data).governor
        return { blockchain, treasury, governor }
    }

    async function upgradeToReleased(
        blockchain: Blockchain,
        treasury: Awaited<ReturnType<typeof stand>>['treasury'],
        governor: Address,
        migrateCode: Cell = seatAuctionCode,
    ) {
        return await treasury.sendUpgradeCode(blockchain.sender(governor), {
            value: toNano('1'),
            newCode: treasuryCode,
            migrateCode,
        })
    }

    // The dry run as the script runs it: the chain's config, clock and the treasury's balance.
    async function dryRun(
        env: Awaited<ReturnType<typeof stand>>,
        opts: { newCode?: Cell; migrateCode?: Cell | null; returnExcess?: Address | null; now?: number } = {},
    ) {
        const contract = await env.blockchain.getContract(treasuryAddress)
        return dryRunUpgrade({
            address: treasuryAddress,
            currentCode: mainnetCode,
            currentData: mainnetData,
            newCode: opts.newCode ?? treasuryCode,
            migrateCode: opts.migrateCode === null ? undefined : (opts.migrateCode ?? seatAuctionCode),
            governor: env.governor,
            returnExcess: opts.returnExcess === undefined ? env.governor : opts.returnExcess,
            config: env.blockchain.config,
            now: opts.now ?? captureTime,
            balance: contract.balance,
        })
    }

    function gasUsed(result: SendMessageResult): bigint {
        const tx = result.transactions.find((t) => t.inMessage?.info.dest?.toString() === treasuryAddress.toString())
        if (tx?.description.type !== 'generic' || tx.description.computePhase.type !== 'vm') {
            throw new Error('no treasury transaction')
        }
        return tx.description.computePhase.gasUsed
    }

    // Every transaction the treasury ran in a result has to have succeeded -- the upgrade is a chain of
    // them and a failure anywhere leaves the account somewhere unintended.
    function expectTreasurySucceeded(transactions: SendMessageResult['transactions']) {
        for (const tx of transactions) {
            if (tx.address !== BigInt('0x' + treasuryAddress.hash.toString('hex'))) continue
            const desc = tx.description
            if (desc.type !== 'generic') continue
            const compute = desc.computePhase
            expect(compute.type === 'vm' && compute.success && compute.exitCode === 0).toBe(true)
            expect(desc.actionPhase?.resultCode ?? 0).toEqual(0)
        }
    }

    function methodIds(code: Cell, keyLen = 19): number[] {
        const out: number[] = []
        if (code.refs.length === 0) return out

        const walk = (slice: Slice, left: number, prefix: string) => {
            // Each bit is read once and kept, because the reads are stateful and the branches are not
            // interchangeable even though they look alike.
            let label = ''
            const long = slice.loadBit()
            if (!long) {
                // hml_short: unary length, then that many bits
                let n = 0
                while (slice.loadBit()) n++
                for (let i = 0; i < n; i++) label += slice.loadBit() ? '1' : '0'
            } else {
                const same = slice.loadBit()
                const width = Math.ceil(Math.log2(left + 1))
                if (!same) {
                    // hml_long: a counted run of bits
                    const n = slice.loadUint(width)
                    for (let i = 0; i < n; i++) label += slice.loadBit() ? '1' : '0'
                } else {
                    // hml_same: one bit repeated
                    const bit = slice.loadBit() ? '1' : '0'
                    label = bit.repeat(slice.loadUint(width))
                }
            }
            const rest = left - label.length
            if (rest === 0) {
                const bits = prefix + label
                let value = parseInt(bits, 2)
                if (bits.startsWith('1')) value -= 1 << bits.length // ids are signed
                out.push(value)
            } else {
                walk(slice.loadRef().beginParse(), rest - 1, prefix + label + '0')
                walk(slice.loadRef().beginParse(), rest - 1, prefix + label + '1')
            }
        }
        walk(code.refs[0].beginParse(), keyLen, '')
        return out.sort((a, b) => a - b)
    }

    it('should read method dictionaries correctly, checked against the treasury', () => {
        // Guards the walker itself. The treasury's ids fall in two bands: small sequential procedure
        // ids, and name-derived get methods at (crc16(name) & 0xffff) | 0x10000, hence >= 65536.
        const ids = methodIds(treasuryCode)
        expect(ids).toContain(0)
        expect(ids.filter((id) => id > 1 && id < 65536).length).toBeGreaterThan(0)
        expect(ids.filter((id) => id >= 65536).length).toBeGreaterThan(0)
        // 0x6d67 sits in the gap between those bands, which is why it cannot collide with a get method.
        expect(ids).not.toContain(migrateMethodId)
    })

    it('should compile both migrators to exactly the entry point and nothing else', () => {
        // EXECUTE does not set c3, so c3 still holds the TREASURY's code while a migrator runs. A
        // non-inlined function in the migrator compiles to CALLDICT and would dispatch into the
        // treasury's own dictionary — silently running a treasury internal with wrong arguments.
        // Exactly two ids means everything is inlined and that cannot happen.
        expect(methodIds(seatAuctionCode)).toEqual([0, migrateMethodId])
        expect(methodIds(stripSeatAuctionCode)).toEqual([0, migrateMethodId])
    })

    it('should compile both migrators without COMMIT or SETCODE', () => {
        // COMMIT locks in c4 and the already-queued set_code action, which makes the checks after the
        // migration decorative. SETCODE is appended after the set_code upgrade_code queued, and the last
        // action wins, so a migrator could redirect the treasury to code the upgrade message never named.
        for (const file of ['seat_auction.fc', 'strip_seat_auction.fc']) {
            const source = readFileSync(__dirname + '/../wrappers/upgrade-code-test/' + file, 'utf8')
            // Comments are stripped first, or the explanation of this very rule would trip it.
            const code = source.replace(/;;.*$/gm, '')
            expect(code).not.toMatch(/\bcommit\s*\(/)
            expect(code).not.toMatch(/\bset_code\s*\(/)
            // A raw asm block could emit either opcode without naming the stdlib function, so migrators
            // are held to plain FunC.
            expect(code).not.toMatch(/\basm\b/)
        }
    })

    // ---------------------------------------------------------------------------------------------
    // The migration itself, against real mainnet bytes.
    // ---------------------------------------------------------------------------------------------

    it('should migrate the live account and land on the plain released code hash', async () => {
        const extBefore = parseExtension(mainnetData)
        const { blockchain, treasury, governor } = await stand()
        const before = await treasury.getTreasuryState()
        expect(before.participations.size).toEqual(2)
        const states = [...before.participations.values()].map((p) => p.state)
        expect(states.sort()).toEqual([ParticipationState.Validating, ParticipationState.Held])
        // the live loan config: the flat seat fee and min_efficiency, no rates of the auction yet
        expect([before.minEfficiency, before.seatFee, before.minSeatRate]).toEqual([600n, toNano('50'), -1n])

        const result = await upgradeToReleased(blockchain, treasury, governor)
        expect(result.transactions).toHaveTransaction({
            to: treasuryAddress,
            body: bodyOp(op.upgradeCode),
            success: true,
        })
        expect(result.transactions).toHaveTransaction({ from: treasuryAddress, body: bodyOp(op.gasExcess) })
        expect(await readCodeHash(blockchain, treasuryAddress)).toEqual(treasuryCode.hash().toString('hex'))
        console.info('migrator gas on the live account: %s', gasUsed(result).toString())

        // the two rates the release writes, and the recipient and stake floors kept
        const after = await treasury.getTreasuryState()
        expect([after.poolFloorRate, after.minSeatRate]).toEqual([585938n, 50000n])
        expect(after.seatFeeRecipient?.toString()).toEqual(before.seatFeeRecipient?.toString())
        expect([after.minRequestStake, after.stakeCapFloor]).toEqual([before.minRequestStake, before.stakeCapFloor])

        // everything else is as it was: both live rounds copied untouched, and no refund (nothing was open)
        expect(
            result.transactions.filter((t) => bodyOp(op.requestRejected)(t.inMessage?.body ?? beginCell().endCell())),
        ).toHaveLength(0)
        expect(after.participations.size).toEqual(2)
        expect([after.totalCoins, after.totalTokens, after.totalStaking, after.totalUnstaking]).toEqual([
            before.totalCoins,
            before.totalTokens,
            before.totalStaking,
            before.totalUnstaking,
        ])
        expect([after.totalBorrowersStake, after.totalRequestFees, after.deficit]).toEqual([
            before.totalBorrowersStake,
            before.totalRequestFees,
            before.deficit,
        ])
        expect(after.governor.toString()).toEqual(extBefore.governor.toString())
        expect(after.halter.toString()).toEqual(extBefore.halter.toString())
        // the root's refs: participations and extension move untouched, the loan config is what changes
        const dataAfter = await readStorage(blockchain, treasuryAddress)
        expect(dataAfter.refs[0].equals(mainnetData.refs[0])).toBe(true)
        expect(dataAfter.refs[1].equals(mainnetData.refs[1])).toBe(false)
        expect(dataAfter.refs[1].refs[0].equals(mainnetData.refs[1].refs[0])).toBe(true) // loan codes
        expect(dataAfter.refs[2].equals(mainnetData.refs[2])).toBe(true)
        for (const round of before.participations.keys()) {
            const p = await treasury.getParticipation(round)
            expect(p.staked?.size).toBeGreaterThan(0)
        }
    })

    it('should restore the previous storage byte for byte with the rollback migrator', async () => {
        const { blockchain, treasury, governor } = await stand()
        await upgradeToReleased(blockchain, treasury, governor)
        expect((await readStorage(blockchain, treasuryAddress)).equals(mainnetData)).toBe(false)

        const back = await treasury.sendUpgradeCode(blockchain.sender(governor), {
            value: toNano('1'),
            newCode: mainnetCode,
            migrateCode: stripSeatAuctionCode,
        })
        expectTreasurySucceeded(back.transactions)
        expect(await readCodeHash(blockchain, treasuryAddress)).toEqual(mainnetCode.hash().toString('hex'))
        // With no bid open the rollback refunds nothing, and it writes back min_efficiency 600 and the flat
        // 50 GRAM seat fee, which are what the live storage holds.
        expect((await readStorage(blockchain, treasuryAddress)).equals(mainnetData)).toBe(true)
        // the code before reads it as it always did
        const state = await treasury.getTreasuryState()
        expect([state.minEfficiency, state.seatFee]).toEqual([600n, toNano('50')])
        expect(state.participations.size).toEqual(2)
    })

    it('should leave data alone when no migrator is supplied', async () => {
        const { blockchain, treasury, governor } = await stand()
        await upgradeToReleased(blockchain, treasury, governor)
        const migrated = await readStorage(blockchain, treasuryAddress)

        const plain = await treasury.sendUpgradeCode(blockchain.sender(governor), {
            value: toNano('1'),
            newCode: treasuryCode,
        })
        expectTreasurySucceeded(plain.transactions)
        expect((await readStorage(blockchain, treasuryAddress)).equals(migrated)).toBe(true)
    })

    it('should reject an empty cell rather than treating it as no migrator', async () => {
        // Absent is the only way to say "no migration". An empty cell is not a second way.
        const { blockchain, treasury, governor } = await stand()
        const codeBefore = await readCodeHash(blockchain, treasuryAddress)
        const dataBefore = await readStorage(blockchain, treasuryAddress)

        const result = await treasury.sendUpgradeCode(blockchain.sender(governor), {
            value: toNano('1'),
            newCode: treasuryCode,
            migrateCode: beginCell().endCell(),
        })
        expect(result.transactions).toHaveTransaction({ to: treasuryAddress, success: false })
        expect(await readCodeHash(blockchain, treasuryAddress)).toEqual(codeBefore)
        expect((await readStorage(blockchain, treasuryAddress)).equals(dataBefore)).toBe(true)
    })

    // ---------------------------------------------------------------------------------------------
    // Failure paths. Given a migrator with no COMMIT and no SETCODE, every failure must leave the
    // treasury exactly as it was — old code, old data.
    // ---------------------------------------------------------------------------------------------

    it('should reject the upgrade from anyone but the governor', async () => {
        const { blockchain, treasury } = await stand()
        const someone = await blockchain.treasury('someone')

        const result = await treasury.sendUpgradeCode(someone.getSender(), {
            value: toNano('1'),
            newCode: treasuryCode,
            migrateCode: seatAuctionCode,
        })
        expect(result.transactions).toHaveTransaction({ to: treasuryAddress, success: false })
        expect((await readStorage(blockchain, treasuryAddress)).equals(mainnetData)).toBe(true)
    })

    it('should revert the whole upgrade when the migrator is not runnable code', async () => {
        const { blockchain, treasury, governor } = await stand()
        const codeBefore = await readCodeHash(blockchain, treasuryAddress)

        const result = await treasury.sendUpgradeCode(blockchain.sender(governor), {
            value: toNano('1'),
            newCode: treasuryCode,
            migrateCode: beginCell().storeUint(0xdeadbeef, 32).endCell(),
        })
        expect(result.transactions).toHaveTransaction({ to: treasuryAddress, success: false })
        expect(await readCodeHash(blockchain, treasuryAddress)).toEqual(codeBefore)
        expect((await readStorage(blockchain, treasuryAddress)).equals(mainnetData)).toBe(true)
    })

    it('should run the migration a second time without changing anything', async () => {
        const { blockchain, treasury, governor } = await stand()
        await upgradeToReleased(blockchain, treasury, governor)
        const dataAfterFirst = await readStorage(blockchain, treasuryAddress)

        // The migrator reads the loan config in either shape and writes the same two rates, and with no
        // bid open it has nothing to refund, so a repeat lands on the same storage.
        const again = await upgradeToReleased(blockchain, treasury, governor)
        expectTreasurySucceeded(again.transactions)
        expect(await readCodeHash(blockchain, treasuryAddress)).toEqual(treasuryCode.hash().toString('hex'))
        expect((await readStorage(blockchain, treasuryAddress)).equals(dataAfterFirst)).toBe(true)
    })

    it('should revert the upgrade from one hour before the base close of the next round, and run a second before', async () => {
        // The window closes at participate_since - 4 h - 1 h of the round config 34 names as next; the
        // multisig executes whenever its last signer signs, so the guard lives in the migrator.
        for (const migrateCode of [seatAuctionCode, stripSeatAuctionCode]) {
            const forward = migrateCode === seatAuctionCode
            const start = await stand(mainnetData, toNano('100'), guardTime)
            const newCode = forward ? treasuryCode : mainnetCode
            const late = await start.treasury.sendUpgradeCode(start.blockchain.sender(start.governor), {
                value: toNano('1'),
                newCode,
                migrateCode,
            })
            expect(late.transactions).toHaveTransaction({ to: treasuryAddress, success: false, exitCode: 0xa102 })
            expect(await readCodeHash(start.blockchain, treasuryAddress)).toEqual(mainnetCode.hash().toString('hex'))
            expect((await readStorage(start.blockchain, treasuryAddress)).equals(mainnetData)).toBe(true)

            const ok = await stand(mainnetData, toNano('100'), guardTime - 1)
            const inTime = await ok.treasury.sendUpgradeCode(ok.blockchain.sender(ok.governor), {
                value: toNano('1'),
                newCode,
                migrateCode,
            })
            expect(inTime.transactions).toHaveTransaction({
                to: treasuryAddress,
                body: bodyOp(op.upgradeCode),
                success: true,
            })
        }
    })

    it('should refuse the upgrade while a participation is distributing', async () => {
        // Inside a decide chain the accepted dict holds requests keyed the old way, which the new code would
        // decide. The capture has no such round, so put one in: the validating round marked distributing.
        const live = await stand()
        const state = await live.treasury.getTreasuryState()
        const round = state.participations
            .keys()
            .find((k) => state.participations.get(k)?.state === ParticipationState.Validating)
        if (round == null) throw new Error('no validating round in the capture')
        state.participations.set(round, { ...state.participations.get(round), state: ParticipationState.Distributing })
        const data = treasuryConfigToCell(state)
        const { blockchain, treasury, governor } = await stand(data)

        const result = await upgradeToReleased(blockchain, treasury, governor)
        expect(result.transactions).toHaveTransaction({ to: treasuryAddress, success: false, exitCode: 0xa101 })
        expect(await readCodeHash(blockchain, treasuryAddress)).toEqual(mainnetCode.hash().toString('hex'))
        expect((await readStorage(blockchain, treasuryAddress)).equals(data)).toBe(true)
    })

    // ---------------------------------------------------------------------------------------------
    // The dry run in scripts/upgradeCode.ts. It replays the upgrade against live state and shows the
    // operator a field-level diff before they sign. A wrong diff would be worse than none, so it is
    // tested against the same real mainnet fixtures.
    // ---------------------------------------------------------------------------------------------

    it('should show a dry-run diff of exactly what the migration changes', async () => {
        const env = await stand()
        const result = await dryRun(env)

        expect(result.failure).toBeUndefined()
        expect(result.ok).toBe(true)
        expect(result.refunds).toEqual({ count: 0, total: 0n })
        expect(result.after?.codeHash).toEqual(treasuryCode.hash().toString('hex'))
        expect(result.after?.dataHash).not.toEqual(result.before.dataHash)

        // the live min_efficiency and flat seat fee read as 0 in the new getter, and the two rates appear
        // in the new fields; nothing else moves
        expect(result.changes.map((c) => [c.field, c.before, c.after])).toEqual([
            ['min_efficiency', '600', '0'],
            ['seat_fee', '50000000000', '0'],
            ['min_seat_rate', 'absent', '50000'],
            ['pool_floor_rate', 'absent', '585938'],
        ])

        const rendered = formatDryRun(result, makePalette(false))
        expect(rendered).toContain(treasuryCode.hash().toString('hex').slice(0, 16))
    })

    it('should itemise every field when the getter shape is stable', async () => {
        // Rehearsing the released code against itself must report nothing moving, which is what proves
        // an empty diff means "nothing changed" rather than "could not tell".
        const { blockchain, treasury, governor } = await stand()
        await upgradeToReleased(blockchain, treasury, governor)
        const result = await dryRunUpgrade({
            address: treasuryAddress,
            currentCode: treasuryCode,
            currentData: await readStorage(blockchain, treasuryAddress),
            newCode: treasuryCode,
            governor,
            returnExcess: governor,
            config: blockchain.config,
            now: captureTime,
            balance: (await blockchain.getContract(treasuryAddress)).balance,
        })

        expect(result.ok).toBe(true)
        expect(result.changes).toEqual([])
        expect(result.before.fields.map((f) => f[0])).toContain('governance_fee')
        expect(result.before.fields.map((f) => f[0])).toContain('pending_take')
        expect(formatDryRun(result, makePalette(false))).toContain('no field changed')
    })

    it('should catch a forgotten migrator in the dry run', async () => {
        // Upgrading the deployed storage to the released code with no migrator leaves the flat 50 GRAM
        // seat fee to be read as the minimum seat rate, which the sanity check refuses.
        const env = await stand()
        const result = await dryRun(env, { migrateCode: null })

        expect(result.ok).toBe(false)
        expect(result.failure).toMatch(/min_seat_rate is 50000000000, outside 0 to 1000000/)
        expect(formatDryRun(result, makePalette(false))).toContain('Do not send this upgrade')
    })

    it('should fail the dry run when the new code sends the treasury balance to the governor', async () => {
        // A test-only copy of the released treasury whose upgrade_data returns the excess with mode 128
        // (send::unreserved_balance) instead of remaining_value: the message still goes to the governor
        // with the right op, but carries the whole treasury.
        const original = 'null(), excess, 0, send::remaining_value + send::ignore_errors);\n\n    throw(0);'
        const draining = original.replace('send::remaining_value', 'send::unreserved_balance')
        const compiled = await compileFunc({
            targets: ['contracts/treasury.fc'],
            sources: (path: string) => {
                const text = readFileSync(__dirname + '/../' + path, 'utf8')
                if (path !== 'contracts/treasury.fc') return text
                expect(text.split(original)).toHaveLength(2)
                return text.replace(original, draining)
            },
        })
        if (compiled.status === 'error') throw new Error(compiled.message)
        const drainingCode = Cell.fromBase64(compiled.codeBoc)

        const result = await dryRun(await stand(), { newCode: drainingCode })
        expect(result.ok).toBe(false)
        expect(result.failure).toMatch(
            /upgrade would send [\d.]+ GRAM to the governor, more than the 1 GRAM it received/,
        )
    })

    it('should pass the dry run when the excess returns to the governor, and fail it otherwise', async () => {
        const env = await stand()
        expect((await dryRun(env)).ok).toBe(true)

        // null is addr_none: the treasury's send is skipped and the excess stays in it
        const none = await dryRun(env, { returnExcess: null })
        expect(none.ok).toBe(false)
        expect(none.failure).toMatch(/gas excess would not reach the governor \(skipped actions: 1, out messages: 0/)
        expect(formatDryRun(none, makePalette(false))).toContain('Do not send this upgrade')

        const other = await dryRun(env, {
            returnExcess: Address.parse('EQBvW8Z5huBkMJYdnfAEM5JqTNkuWX3diqYENkWsIL0XggGG'),
        })
        expect(other.ok).toBe(false)
        expect(other.failure).toMatch(
            /gas excess would not reach the governor \(skipped actions: 0, out messages: 1 to /,
        )
    })

    it('should fail the dry run past the migrator window', async () => {
        const env = await stand()
        const late = await dryRun(env, { now: guardTime })
        expect(late.ok).toBe(false)
        expect(late.exitCode).toEqual(0xa102)
        expect(formatDryRun(late, makePalette(false))).toContain('Do not send this upgrade')
    })

    // Built at runtime so no control character ever appears inside a regex literal.
    const esc = String.fromCharCode(27)
    const stripAnsi = (text: string) => text.split(new RegExp(esc + '\\[[0-9;]*m', 'g')).join('')

    it('should colour the diff, and emit no escape codes when colour is off', async () => {
        const result = await dryRun(await stand())

        const plain = formatDryRun(result, makePalette(false))
        expect(plain.includes(esc)).toBe(false)

        const coloured = formatDryRun(result, makePalette(true))
        expect(coloured).toContain('\u001b[31m') // removed value, red
        expect(coloured).toContain('\u001b[32m') // added value, green
        expect(coloured).toContain('\u001b[1;33m') // the state-diff headline, bold yellow

        // Colour must not change the words, only their presentation.
        expect(stripAnsi(coloured)).toEqual(plain)
    })

    it('should colour a failed dry run red', async () => {
        const result = await dryRun(await stand(), { migrateCode: null })
        expect(result.ok).toBe(false)
        expect(formatDryRun(result, makePalette(true))).toContain('\u001b[1;31m')
        expect(formatDryRun(result, makePalette(false)).includes(esc)).toBe(false)
    })

    it('should fail the dry run when the new code cannot read the participation records', async () => {
        // A test-only treasury whose records carry one more coins field after pending_take. Its
        // load_data() reads the root, which is unchanged, so the upgrade itself succeeds, and only the
        // getters that unpack a record fail. That is the shape of a migrator that rewrites the root but
        // forgets the records, so the dry run has to refuse it rather than report a partial diff.
        const original = 'int pending_take = s~load_coins();\n    s.end_parse();'
        const longer = 'int pending_take = s~load_coins();\n    s~load_coins();\n    s.end_parse();'
        const compiled = await compileFunc({
            targets: ['contracts/treasury.fc'],
            sources: (path: string) => {
                const text = readFileSync(__dirname + '/../' + path, 'utf8')
                if (path !== 'contracts/treasury.fc') return text
                expect(text.split(original)).toHaveLength(2)
                return text.replace(original, longer)
            },
        })
        if (compiled.status === 'error') throw new Error(compiled.message)
        const longerCode = Cell.fromBase64(compiled.codeBoc)

        const env = await stand()
        const upgraded = await env.treasury.sendUpgradeCode(env.blockchain.sender(env.governor), {
            value: toNano('1'),
            newCode: longerCode,
            migrateCode: seatAuctionCode,
        })
        expect(upgraded.transactions).toHaveTransaction({ to: treasuryAddress, success: true })

        const result = await dryRun(env, { newCode: longerCode })
        expect(result.ok).toBe(false)
        expect(result.failure).toMatch(/get_participation\(\d+\) fails with exit code/)
        expect(formatDryRun(result, makePalette(false))).toContain('Do not send this upgrade')
    })

    it('should refuse a migrator that would corrupt storage, in the dry run', async () => {
        const result = await dryRun(await stand(), { migrateCode: beginCell().storeUint(0xdeadbeef, 32).endCell() })

        expect(result.ok).toBe(false)
        expect(result.after).toBeUndefined()
        expect(result.changes).toHaveLength(0)
    })
})
