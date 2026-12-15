import { compile } from '@ton/blueprint'
import { compileFunc } from '@ton-community/func-js'
import { Blockchain, SendMessageResult, createShardAccount } from '@ton/sandbox'
import '@ton/test-utils'
import { Address, Cell, Dictionary, Slice, beginCell, toNano } from '@ton/core'
import { readFileSync } from 'fs'
import { bodyOp, createVset, setConfig } from './helper'
import { config, op } from '../wrappers/common'
import { ParticipationState, Treasury, participationDictionaryValue } from '../wrappers/Treasury'
import { dryRunUpgrade, formatDryRun } from '../wrappers/migrationDryRun'
import { makePalette } from '../wrappers/colors'

// The live treasury account captured from mainnet on 2026-12-13 04:39 UTC (last transaction lt
// 122804199000003): its code as deployed (the seat fee auction release, 7cc86109...), and its storage
// cell exactly as it stands.
//
// No migrator is pending, so this rehearses an upgrade with none: upgrade_code installs the new code,
// and the template's own load_data() + governor check prove the storage is still readable and still
// ours. HEAD's code is the live code for now, so this is a same-code rehearsal until the next release
// brings a migrator. The migrator machinery (the `migrate_code` cell, run_migrator, the failure paths)
// is still exercised with throwaway migrators.
const treasuryAddress = Address.parse('EQCLyZHP4Xe8fpchQz76O-_RmUhaVc_9BAoGyJrwJrcbz2eZ')

// The id the treasury enters a migrator at, matching `run_migrator` in treasury.fc.
const migrateMethodId = 0x6d67

// The capture's clock, and config 34 as it stood at the capture (get_times: current round since 1797082888, next since 1797148424).
const captureTime = 1797136743
const currentRoundSince = 1797082888n
const nextRoundSince = 1797148424n

describe('Treasury Migration', () => {
    let treasuryCode: Cell
    let mainnetCode: Cell
    let mainnetData: Cell
    let guardCode: Cell
    let stripCode: Cell

    beforeAll(async () => {
        treasuryCode = await compile('Treasury')
        guardCode = await compile('upgrade-code-test/GuardNotDistributing')
        stripCode = await compile('upgrade-code-test/StripBundle202612')
        mainnetCode = Cell.fromBoc(readFileSync(__dirname + '/fixtures/treasury-live-code.boc'))[0]
        mainnetData = Cell.fromBoc(readFileSync(__dirname + '/fixtures/treasury-live-state.boc'))[0]
        expect(mainnetCode.hash().toString('hex').startsWith('7cc86109')).toBe(true)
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
        migrateCode?: Cell,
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
            migrateCode: opts.migrateCode ?? undefined,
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

    // ---------------------------------------------------------------------------------------------
    // The upgrade, against real mainnet bytes.
    // ---------------------------------------------------------------------------------------------

    it('should upgrade the live account with no migrator and land on the released code hash', async () => {
        const { blockchain, treasury, governor } = await stand()
        const before = await treasury.getTreasuryState()
        expect(before.participations.size).toBeGreaterThan(0)

        const result = await treasury.sendUpgradeCode(blockchain.sender(governor), {
            value: toNano('1'),
            newCode: treasuryCode,
        })
        expect(result.transactions).toHaveTransaction({
            to: treasuryAddress,
            body: bodyOp(op.upgradeCode),
            success: true,
        })
        expect(result.transactions).toHaveTransaction({ from: treasuryAddress, body: bodyOp(op.gasExcess) })
        expectTreasurySucceeded(result.transactions)
        expect(await readCodeHash(blockchain, treasuryAddress)).toEqual(treasuryCode.hash().toString('hex'))
        console.info('upgrade gas on the live account: %s', gasUsed(result).toString())

        // no migrator: the storage is exactly what was on chain
        expect((await readStorage(blockchain, treasuryAddress)).equals(mainnetData)).toBe(true)
        const after = await treasury.getTreasuryState()
        expect(after.governor.toString()).toEqual(parseExtension(mainnetData).governor.toString())
        expect([after.totalCoins, after.totalTokens, after.totalStaking, after.totalUnstaking]).toEqual([
            before.totalCoins,
            before.totalTokens,
            before.totalStaking,
            before.totalUnstaking,
        ])
        for (const round of before.participations.keys()) {
            const p = await treasury.getParticipation(round)
            expect(p.staked?.size).toBeGreaterThanOrEqual(0)
        }
    })

    it('should refuse a revision between the close and participate_since after the upgrade, and leave the request alone', async () => {
        const { blockchain, treasury, governor } = await stand()
        const times = await treasury.getTimes()
        expect(times.nextRoundSince).toEqual(nextRoundSince)
        const participation = (await treasury.getTreasuryState()).participations.get(nextRoundSince)
        const id = [...(participation?.requests?.keys() ?? [])][0]
        const request = participation?.requests?.get(id)
        if (request === undefined) throw new Error('the live fixture has no request in the next round')
        const borrower = Address.parseRaw('0:' + id.toString(16).padStart(64, '0'))
        const standing = await treasury.getLoanRequest(nextRoundSince, borrower)
        expect(standing.found).toBe(true)

        // between the close and participate_since: the close is the later of the base close and the stored one
        const participateSince = Number(times.participateSince)
        const close = Math.max(
            participateSince - 14400,
            Number((await treasury.getParticipation(nextRoundSince)).stakeHeldUntil),
        )
        const at = Math.min(close + 60, participateSince - 1)
        expect(at).toBeGreaterThanOrEqual(close)
        blockchain.now = at

        const revise = () =>
            treasury.sendRequestLoanV2(blockchain.sender(borrower), {
                value: toNano('1'),
                roundSince: nextRoundSince,
                loanAmount: request.loanAmount,
                seatFee: request.seatFee ?? 0n,
                maxStake: request.maxStake ?? 0n,
                newStakeMsg: request.newStakeMsg,
            })

        const up = await upgradeToReleased(blockchain, treasury, governor)
        expectTreasurySucceeded(up.transactions)
        const stateBefore = await readStorage(blockchain, treasuryAddress)
        const refused = await revise()
        expect(refused.transactions).toHaveTransaction({
            from: borrower,
            to: treasuryAddress,
            body: bodyOp(op.requestLoanV2),
            success: false,
            exitCode: 201, // err::not_accepting_loan_requests
        })
        expect(refused.transactions).toHaveTransaction({ from: treasuryAddress, to: borrower, inMessageBounced: true })
        expect((await readStorage(blockchain, treasuryAddress)).equals(stateBefore)).toBe(true)
        expect(await treasury.getLoanRequest(nextRoundSince, borrower)).toEqual(standing)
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

    it('should upgrade a second time without changing anything', async () => {
        const { blockchain, treasury, governor } = await stand()
        const send = () =>
            treasury.sendUpgradeCode(blockchain.sender(governor), { value: toNano('1'), newCode: treasuryCode })
        await send()
        const dataAfterFirst = await readStorage(blockchain, treasuryAddress)
        const again = await send()
        expectTreasurySucceeded(again.transactions)
        expect(await readCodeHash(blockchain, treasuryAddress)).toEqual(treasuryCode.hash().toString('hex'))
        expect((await readStorage(blockchain, treasuryAddress)).equals(dataAfterFirst)).toBe(true)
    })

    // ---------------------------------------------------------------------------------------------
    // The dry run in scripts/upgradeCode.ts. It replays the upgrade against live state and shows the
    // operator a field-level diff before they sign. A wrong diff would be worse than none, so it is
    // tested against the same real mainnet fixtures.
    // ---------------------------------------------------------------------------------------------

    it('should show an empty dry-run diff for a same-code upgrade', async () => {
        const env = await stand()
        const result = await dryRun(env)

        expect(result.failure).toBeUndefined()
        expect(result.ok).toBe(true)
        expect(result.refunds).toEqual({ count: 0, total: 0n })
        expect(result.after?.codeHash).toEqual(treasuryCode.hash().toString('hex'))
        expect(result.after?.dataHash).toEqual(result.before.dataHash)
        expect(result.changes).toEqual([])

        const rendered = formatDryRun(result, makePalette(false))
        expect(rendered).toContain(treasuryCode.hash().toString('hex').slice(0, 16))
    })

    it('should itemise every field when the getter shape is stable', async () => {
        // Rehearsing the released code against itself must report nothing moving, which is what proves
        // an empty diff means "nothing changed" rather than "could not tell".
        const env = await stand()
        const result = await dryRun(env)

        expect(result.ok).toBe(true)
        expect(result.changes).toEqual([])
        expect(result.before.fields.map((f) => f[0])).toContain('governance_fee')
        expect(result.before.fields.map((f) => f[0])).toContain('pending_take')
        expect(formatDryRun(result, makePalette(false))).toContain('no field changed')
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

    // Built at runtime so no control character ever appears inside a regex literal.
    const esc = String.fromCharCode(27)
    const stripAnsi = (text: string) => text.split(new RegExp(esc + '\\[[0-9;]*m', 'g')).join('')

    it('should emit no escape codes when colour is off, and colour must not change the words', async () => {
        const result = await dryRun(await stand())

        const plain = formatDryRun(result, makePalette(false))
        expect(plain.includes(esc)).toBe(false)
        expect(stripAnsi(formatDryRun(result, makePalette(true)))).toEqual(plain)
    })

    it('should colour a failed dry run red', async () => {
        const result = await dryRun(await stand(), { migrateCode: beginCell().storeUint(0xdeadbeef, 32).endCell() })
        expect(result.ok).toBe(false)
        expect(formatDryRun(result, makePalette(true))).toContain('\u001b[1;31m')
        expect(formatDryRun(result, makePalette(false)).includes(esc)).toBe(false)
    })

    it('should fail the dry run when the new code cannot read the participation records', async () => {
        // A test-only treasury whose records carry one more coins field after the optional tail. Its
        // load_data() reads the root, which is unchanged, so the upgrade itself succeeds, and only the
        // getters that unpack a record fail. That is the shape of a migrator that rewrites the root but
        // forgets the records, so the dry run has to refuse it rather than report a partial diff.
        const original = 'measured_pool_gain = s~load_coins();\n    }\n    s.end_parse();'
        const longer = 'measured_pool_gain = s~load_coins();\n    }\n    s~load_coins();\n    s.end_parse();'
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

    // ---------------------------------------------------------------------------------------------
    // The December 2026 bundle: the guard-only upgrade migrator and the rollback strip migrator.
    // ---------------------------------------------------------------------------------------------

    it('should compile both bundle migrators to exactly the entry point and nothing else', () => {
        // Same rule as for every migrator: no CALLDICT into the treasury's own dictionary.
        expect(methodIds(guardCode)).toEqual([0, migrateMethodId])
        expect(methodIds(stripCode)).toEqual([0, migrateMethodId])
    })

    it('should compile both bundle migrators without COMMIT or SETCODE', () => {
        // COMMIT would lock in the queued set_code before the checks, and SETCODE could redirect the
        // treasury to code the upgrade message never named. A raw asm block could emit either.
        for (const file of ['guard_not_distributing.fc', 'strip_bundle_2026_12.fc']) {
            const source = readFileSync(__dirname + '/../wrappers/upgrade-code-test/' + file, 'utf8')
            const code = source.replace(/;;.*$/gm, '')
            expect(code).not.toMatch(/\bcommit\s*\(/)
            expect(code).not.toMatch(/\bset_code\s*\(/)
            expect(code).not.toMatch(/\basm\b/)
        }
    })

    // The root of a treasury storage cell, with its participation records read and written back by the
    // wrapper. Everything else is copied field by field, so an unchanged root stays byte-exact.
    function rewriteParticipations(
        data: Cell,
        change: (round: bigint, p: ReturnType<typeof participationDictionaryValue.parse>) => void,
    ): Cell {
        const s = data.beginParse()
        const coins = [0, 1, 2, 3, 4, 5, 6].map(() => s.loadCoins())
        const parent = s.loadAddressAny()
        const dict = Dictionary.loadDirect(Dictionary.Keys.BigUint(32), participationDictionaryValue, s.loadMaybeRef())
        for (const round of dict.keys()) {
            const p = dict.get(round)
            if (p == null) continue
            change(round, p)
            dict.set(round, p)
        }
        const stopped = s.loadBit()
        const b = beginCell()
        for (const c of coins) b.storeCoins(c)
        b.storeAddress(parent).storeDict(dict).storeBit(stopped).storeRef(s.loadRef()).storeRef(s.loadRef())
        return b.endCell()
    }

    async function putStorage(env: Awaited<ReturnType<typeof stand>>, code: Cell, data: Cell) {
        const contract = await env.blockchain.getContract(treasuryAddress)
        await env.blockchain.setShardAccount(
            treasuryAddress,
            createShardAccount({ workchain: 0, address: treasuryAddress, code, data, balance: contract.balance }),
        )
    }

    async function getterLength(env: Awaited<ReturnType<typeof stand>>, method: string): Promise<number> {
        const result = await env.blockchain.runGetMethod(treasuryAddress, method)
        expect(result.exitCode).toEqual(0)
        return result.stack.length
    }

    function pendingTakes(data: Cell): Map<bigint, bigint | undefined> {
        const out = new Map<bigint, bigint | undefined>()
        rewriteParticipations(data, (round, p) => out.set(round, p.pendingTake))
        return out
    }

    it('should land the guard-only upgrade on the live fixture with storage unchanged, and the dry run passes', async () => {
        const env = await stand()
        const dry = await dryRun(env, { migrateCode: guardCode })
        expect(dry.failure).toBeUndefined()
        expect(dry.ok).toBe(true)
        expect(dry.changes).toEqual([])
        expect(dry.after?.dataHash).toEqual(dry.before.dataHash)

        expect(await getterLength(env, 'get_treasury_state')).toEqual(35)
        const result = await upgradeToReleased(env.blockchain, env.treasury, env.governor, guardCode)
        expect(result.transactions).toHaveTransaction({
            to: treasuryAddress,
            body: bodyOp(op.upgradeCode),
            success: true,
        })
        expectTreasurySucceeded(result.transactions)
        console.info('guard-only upgrade gas: %s', gasUsed(result).toString())
        expect(await readCodeHash(env.blockchain, treasuryAddress)).toEqual(treasuryCode.hash().toString('hex'))
        const after = await readStorage(env.blockchain, treasuryAddress)
        expect(after.bits.length).toEqual(mainnetData.bits.length)
        expect(after.equals(mainnetData)).toBe(true)
        expect(await getterLength(env, 'get_treasury_state')).toEqual(39)
    })

    it('should refuse the guard-only upgrade while a participation is distributing', async () => {
        const env = await stand()
        let forced = false
        const data = rewriteParticipations(mainnetData, (_, p) => {
            if (!forced) p.state = ParticipationState.Distributing
            forced = true
        })
        await putStorage(env, mainnetCode, data)

        const dry = await dryRunWith(env, mainnetCode, data, treasuryCode, guardCode)
        expect(dry.ok).toBe(false)
        expect(dry.exitCode).toEqual(0xa101)

        const result = await upgradeToReleased(env.blockchain, env.treasury, env.governor, guardCode)
        expect(result.transactions).toHaveTransaction({ to: treasuryAddress, success: false, exitCode: 0xa101 })
        expect(await readCodeHash(env.blockchain, treasuryAddress)).toEqual(mainnetCode.hash().toString('hex'))
        expect((await readStorage(env.blockchain, treasuryAddress)).equals(data)).toBe(true)
    })

    it('should refuse the strip upgrade while a participation is distributing', async () => {
        const env = await stand()
        const data = rewriteParticipations(mainnetData, (_, p) => {
            p.state = ParticipationState.Distributing
        })
        await putStorage(env, treasuryCode, data)
        const result = await env.treasury.sendUpgradeCode(env.blockchain.sender(env.governor), {
            value: toNano('1'),
            newCode: mainnetCode,
            migrateCode: stripCode,
        })
        expect(result.transactions).toHaveTransaction({ to: treasuryAddress, success: false, exitCode: 0xa101 })
        expect(await readCodeHash(env.blockchain, treasuryAddress)).toEqual(treasuryCode.hash().toString('hex'))
        expect((await readStorage(env.blockchain, treasuryAddress)).equals(data)).toBe(true)
    })

    it('should roll back to the live code with the strip migrator, and fail without it', async () => {
        const env = await stand()
        const up = await upgradeToReleased(env.blockchain, env.treasury, env.governor, guardCode)
        expectTreasurySucceeded(up.transactions)

        const governorSender = env.blockchain.sender(env.governor)
        await env.treasury.sendSetAssumedFine(governorSender, { value: toNano('1'), finePart: 500000n })
        await env.treasury.sendSetDepositPricing(governorSender, {
            value: toNano('1'),
            margin: 1311n,
            rates: { lastMeasuredRate: 585938n, previousMeasuredRate: 585938n },
        })
        const floors = await env.treasury.sendSetAuctionFloorsV2(governorSender, {
            value: toNano('1'),
            poolFloorRate: 585938n,
            minRequestStake: 680000n,
            stakeCapFloor: 0n,
        })
        expectTreasurySucceeded(floors.transactions)

        // Stands in for the round: every record carries the tail that distribute and recovery write.
        const withTail = rewriteParticipations(await readStorage(env.blockchain, treasuryAddress), (_, p) => {
            p.rateP = 585938n
            p.weightW = toNano('1000')
            p.gainG = toNano('5')
        })
        await putStorage(env, treasuryCode, withTail)
        const takesBefore = pendingTakes(withTail)
        expect(takesBefore.size).toBeGreaterThan(0)

        // Without the strip migrator the upgrade itself lands, because its parse check reads only the root,
        // but the live code then cannot read the records or the loan config, and the dry run refuses it.
        const snapshot = env.blockchain.snapshot()
        const dryBare = await dryRunWith(env, treasuryCode, withTail, mainnetCode, undefined)
        expect(dryBare.ok).toBe(false)
        const bare = await env.treasury.sendUpgradeCode(governorSender, { value: toNano('1'), newCode: mainnetCode })
        expect(bare.transactions).toHaveTransaction({ to: treasuryAddress, success: true })
        await expect(env.blockchain.runGetMethod(treasuryAddress, 'get_treasury_state')).rejects.toThrow(/exit_code/)
        await env.blockchain.loadFrom(snapshot)
        expect(await readCodeHash(env.blockchain, treasuryAddress)).toEqual(treasuryCode.hash().toString('hex'))

        const dry = await dryRunWith(env, treasuryCode, withTail, mainnetCode, stripCode)
        expect(dry.failure).toBeUndefined()
        expect(dry.ok).toBe(true)

        const back = await env.treasury.sendUpgradeCode(governorSender, {
            value: toNano('1'),
            newCode: mainnetCode,
            migrateCode: stripCode,
        })
        expect(back.transactions).toHaveTransaction({
            to: treasuryAddress,
            body: bodyOp(op.upgradeCode),
            success: true,
        })
        expectTreasurySucceeded(back.transactions)
        console.info('strip rollback gas: %s', gasUsed(back).toString())
        expect(await readCodeHash(env.blockchain, treasuryAddress)).toEqual(mainnetCode.hash().toString('hex'))

        const stripped = await readStorage(env.blockchain, treasuryAddress)
        expect(pendingTakes(stripped)).toEqual(takesBefore)
        rewriteParticipations(stripped, (_, p) => {
            expect(p.rateP).toBeUndefined()
            expect(p.gainG).toBeUndefined()
        })
        expect(await getterLength(env, 'get_treasury_state')).toEqual(35)
        for (const round of takesBefore.keys()) {
            expect(await getterLength_participation(env, round)).toBeGreaterThan(0)
        }
        const staker = await env.blockchain.treasury('staker', { balance: toNano('10000') })
        const deposit = await env.treasury.sendDepositCoins(staker.getSender(), { value: toNano('100') })
        expect(deposit.transactions).toHaveTransaction({ from: staker.address, to: treasuryAddress, success: true })
    })

    async function getterLength_participation(env: Awaited<ReturnType<typeof stand>>, round: bigint) {
        const result = await env.blockchain.runGetMethod(treasuryAddress, 'get_participation', [
            { type: 'int', value: round },
        ])
        expect(result.exitCode).toEqual(0)
        return result.stack.length
    }

    // The dry run of an upgrade from the given code and storage.
    async function dryRunWith(
        env: Awaited<ReturnType<typeof stand>>,
        currentCode: Cell,
        currentData: Cell,
        newCode: Cell,
        migrateCode: Cell | undefined,
    ) {
        const contract = await env.blockchain.getContract(treasuryAddress)
        return dryRunUpgrade({
            address: treasuryAddress,
            currentCode,
            currentData,
            newCode,
            migrateCode,
            governor: env.governor,
            returnExcess: env.governor,
            config: env.blockchain.config,
            now: captureTime,
            balance: contract.balance,
        })
    }
})
