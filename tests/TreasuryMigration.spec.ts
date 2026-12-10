import { compile } from '@ton/blueprint'
import { compileFunc } from '@ton-community/func-js'
import { Blockchain, SendMessageResult, createShardAccount, internal } from '@ton/sandbox'
import '@ton/test-utils'
import { Address, Builder, Cell, Dictionary, DictionaryValue, Slice, beginCell, toNano } from '@ton/core'
import { readFileSync } from 'fs'
import { bodyOp } from './helper'
import { op } from '../wrappers/common'
import {
    Participation,
    ParticipationState,
    Request,
    Treasury,
    requestDictionaryValue,
    sortedDictionaryValue,
} from '../wrappers/Treasury'
import { dryRunUpgrade, formatDryRun } from '../wrappers/migrationDryRun'
import { makePalette } from '../wrappers/colors'

// The live treasury account captured from mainnet on 2026-11-27 (last transaction lt 119414629000065): its
// code as deployed (the soft-close release, 5f22ab65...), and its storage cell exactly as it stands, with
// two rounds owing: one held with three loans, one validating with two.
//
// This release appends pending_take to every participation record and drops the instant_mint bit from
// the root, so every existing treasury needs its storage rewritten during the upgrade, by the
// AddPendingTake migrator. RemovePendingTake is its reverse, kept ready for a rollback to the code before.
//
// Only the migration being released is exercised here, against the state it will actually migrate. The
// migration runs as a `migrate_code` cell carried inside the upgrade message: upgrade_code installs the
// new code, the treasury blesses the migrator and executes it once, and then the template's own
// load_data() + governor check prove the result is readable and still ours. Nothing one-off is ever
// stored on chain and the released hash stays the hash of the plain contract.
const treasuryAddress = Address.parse('EQCLyZHP4Xe8fpchQz76O-_RmUhaVc_9BAoGyJrwJrcbz2eZ')

// The id the treasury enters a migrator at, matching `run_migrator` in treasury.fc.
const migrateMethodId = 0x6d67

// The participation record of the code before this release: everything up to stake_held_until.
const previousParticipationValue: DictionaryValue<Participation> = {
    serialize: function (src: Participation, builder: Builder) {
        builder
            .storeUint(src.state ?? 0, 4)
            .storeUint(src.size ?? 0, 16)
            .storeDict(src.sorted)
            .storeDict(src.requests)
            .storeMaybeRef(src.rejected ?? null)
            .storeMaybeRef(src.accepted ?? null)
            .storeMaybeRef(src.accrued ?? null)
            .storeDict(src.staked)
            .storeDict(src.recovering)
            .storeCoins(src.totalStaked ?? 0)
            .storeCoins(src.totalRecovered ?? 0)
            .storeUint(src.currentVsetHash ?? 0, 256)
            .storeUint(src.stakeHeldFor ?? 0, 32)
            .storeUint(src.stakeHeldUntil ?? 0, 32)
    },
    parse: function (): Participation {
        throw new Error('not used')
    },
}

describe('Treasury Migration', () => {
    let treasuryCode: Cell
    let migratorCode: Cell
    let reverseCode: Cell
    let stripCode: Cell
    let seatAuctionCode: Cell
    let stripSeatAuctionCode: Cell
    let rootOnlyCode: Cell
    let mainnetCode: Cell
    let mainnetData: Cell

    beforeAll(async () => {
        treasuryCode = await compile('Treasury')
        migratorCode = await compile('upgrade-code-test/AddPendingTake')
        reverseCode = await compile('upgrade-code-test/RemovePendingTake')
        stripCode = await compile('upgrade-code-test/StripSeatFee')
        seatAuctionCode = await compile('upgrade-code-test/SeatAuction')
        stripSeatAuctionCode = await compile('upgrade-code-test/StripSeatAuction')
        rootOnlyCode = await compile('upgrade-code-test/DropInstantMintBit')
        mainnetCode = Cell.fromBoc(readFileSync(__dirname + '/fixtures/treasury-live-code.boc'))[0]
        mainnetData = Cell.fromBoc(readFileSync(__dirname + '/fixtures/treasury-live-state.boc'))[0]
        expect(mainnetCode.hash().toString('hex').startsWith('5f22ab65')).toBe(true)
    })

    // The deployed root, read by hand: the instant_mint bit after stopped.
    function parseOldRoot(data: Cell) {
        const s = data.beginParse()
        const parsed = {
            totalCoins: s.loadCoins(),
            totalTokens: s.loadCoins(),
            totalStaking: s.loadCoins(),
            totalUnstaking: s.loadCoins(),
            totalBorrowersStake: s.loadCoins(),
            totalRequestFees: s.loadCoins(),
            deficit: s.loadCoins(),
            parent: s.loadAddress(),
            participations: s.loadMaybeRef(),
            stopped: s.loadBit(),
            instantMint: s.loadBit(),
            loanConfig: s.loadRef(),
            extension: s.loadRef(),
        }
        s.endParse()
        return parsed
    }

    // The released root: the same without the instant_mint bit. Every parse ends exactly where the
    // layout does.
    function parseNewRoot(data: Cell) {
        const s = data.beginParse()
        const parsed = {
            totalCoins: s.loadCoins(),
            totalTokens: s.loadCoins(),
            totalStaking: s.loadCoins(),
            totalUnstaking: s.loadCoins(),
            totalBorrowersStake: s.loadCoins(),
            totalRequestFees: s.loadCoins(),
            deficit: s.loadCoins(),
            parent: s.loadAddress(),
            participations: s.loadMaybeRef(),
            stopped: s.loadBit(),
            loanConfig: s.loadRef(),
            extension: s.loadRef(),
        }
        s.endParse()
        return parsed
    }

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

    // A participation record, read by hand: the fields of the old layout, and the bits left after them.
    function parseRecord(s: Slice) {
        const parsed = {
            state: s.loadUint(4),
            size: s.loadUint(16),
            dicts: [0, 1, 2, 3, 4, 5, 6].map(() => s.loadMaybeRef()),
            totalStaked: s.loadCoins(),
            totalRecovered: s.loadCoins(),
            vsetHash: s.loadUintBig(256),
            heldFor: s.loadUint(32),
            heldUntil: s.loadUint(32),
        }
        return { parsed, rest: s }
    }

    function records(root: Cell | null): Map<bigint, Slice> {
        const out = new Map<bigint, Slice>()
        if (root == null) return out
        const raw = root.beginParse().loadDictDirect(Dictionary.Keys.BigUint(32), {
            serialize: () => undefined,
            parse: (src: Slice) => src.clone(),
        })
        for (const [k, v] of raw) out.set(k, v)
        return out
    }

    // Σ min_payment over a record's accrued, staked and recovering dicts (the 5th to 7th).
    function agreedTake(dicts: (Cell | null)[]): bigint {
        let sum = 0n
        for (const d of dicts.slice(4, 7)) {
            if (d == null) continue
            const parsed = d.beginParse().loadDictDirect(Dictionary.Keys.BigUint(256), requestDictionaryValue)
            for (const r of parsed.values()) sum += r.minPayment
        }
        return sum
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

    async function stand(data: Cell = mainnetData, balance: bigint = toNano('100')) {
        const blockchain = await Blockchain.create()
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
        migrateCode: Cell = migratorCode,
    ) {
        return await treasury.sendUpgradeCode(blockchain.sender(governor), {
            value: toNano('1'),
            newCode: treasuryCode,
            migrateCode,
        })
    }

    // The live root with its participations, and optionally total_staking, replaced; old layout.
    function liveWith(
        participations: Dictionary<bigint, Participation>,
        totalStaking?: bigint,
        borrowersStake?: bigint,
    ): Cell {
        const old = parseOldRoot(mainnetData)
        return beginCell()
            .storeCoins(old.totalCoins)
            .storeCoins(old.totalTokens)
            .storeCoins(totalStaking ?? old.totalStaking)
            .storeCoins(old.totalUnstaking)
            .storeCoins(borrowersStake ?? old.totalBorrowersStake)
            .storeCoins(old.totalRequestFees)
            .storeCoins(old.deficit)
            .storeAddress(old.parent)
            .storeDict(participations)
            .storeBit(old.stopped)
            .storeBit(old.instantMint)
            .storeRef(old.loanConfig)
            .storeRef(old.extension)
            .endCell()
    }

    // `count` requests, each with its own min_payment, keyed by address, as a dict and as its raw cell.
    function requestsOf(count: number, base: bigint) {
        const dict = Dictionary.empty(Dictionary.Keys.BigUint(256), requestDictionaryValue)
        let sum = 0n
        for (let i = 0; i < count; i++) {
            const request: Request = {
                minPayment: toNano('900') + base + BigInt(i),
                borrowerRewardShare: 1799n,
                loanAmount: toNano('700000'),
                accrueAmount: toNano('300000'),
                stakeAmount: toNano('1200'),
                requestFee: 0n,
                maxStake: toNano('3000000'),
                newStakeMsg: beginCell().storeUint(i, 256).storeRef(beginCell().storeUint(i, 256)).endCell(),
            }
            dict.set(0x1000n * base + BigInt(i) + 1n, request)
            sum += request.minPayment
        }
        return { dict, cell: count > 0 ? beginCell().storeDictDirect(dict).endCell() : null, sum }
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
        expect(methodIds(migratorCode)).toEqual([0, migrateMethodId])
        expect(methodIds(reverseCode)).toEqual([0, migrateMethodId])
        expect(methodIds(stripCode)).toEqual([0, migrateMethodId])
        expect(methodIds(seatAuctionCode)).toEqual([0, migrateMethodId])
        expect(methodIds(stripSeatAuctionCode)).toEqual([0, migrateMethodId])
    })

    it('should compile both migrators without COMMIT or SETCODE', () => {
        // COMMIT locks in c4 and the already-queued set_code action, which makes the checks after the
        // migration decorative. SETCODE is appended after the set_code upgrade_code queued, and the last
        // action wins, so a migrator could redirect the treasury to code the upgrade message never named.
        for (const file of [
            'add_pending_take.fc',
            'remove_pending_take.fc',
            'strip_seat_fee.fc',
            'seat_auction.fc',
            'strip_seat_auction.fc',
        ]) {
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

    it('should migrate the live account to the released layout and land on the plain released code hash', async () => {
        const before = parseOldRoot(mainnetData)
        const extBefore = parseExtension(mainnetData)
        const governanceFee = BigInt(before.loanConfig.beginParse().loadUint(16))
        const { blockchain, treasury, governor } = await stand()

        const result = await upgradeToReleased(blockchain, treasury, governor)
        expect(result.transactions).toHaveTransaction({
            to: treasuryAddress,
            body: bodyOp(op.upgradeCode),
            success: true,
        })
        expect(result.transactions).toHaveTransaction({ from: treasuryAddress, body: bodyOp(op.gasExcess) })
        expect(await readCodeHash(blockchain, treasuryAddress)).toEqual(treasuryCode.hash().toString('hex'))
        console.info('migrator gas on the live account: %s', gasUsed(result).toString())

        // the root keeps every field but the instant_mint bit, and moves its refs untouched
        const dataAfter = await readStorage(blockchain, treasuryAddress)
        const after = parseNewRoot(dataAfter)
        expect(before.instantMint).toBe(true)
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
        expect(after.parent.toString()).toEqual(before.parent.toString())
        expect(after.stopped).toEqual(before.stopped)
        expect(after.loanConfig.equals(before.loanConfig)).toBe(true)
        expect(after.extension.equals(before.extension)).toBe(true)

        // every record keeps its bits and refs and gains its pending take: the sum of its loans' min_payment
        const oldRecords = records(before.participations)
        const newRecords = records(after.participations)
        expect([...newRecords.keys()]).toEqual([...oldRecords.keys()])
        expect(oldRecords.size).toEqual(2)
        let total = 0n
        for (const [round, oldRecord] of oldRecords) {
            const newRecord = must(newRecords.get(round))
            const { parsed } = parseRecord(oldRecord.clone())
            const { rest } = parseRecord(newRecord.clone())
            const pending = rest.loadCoins()
            rest.endParse()
            expect([ParticipationState.Held as number, ParticipationState.Validating as number]).toContain(parsed.state)
            expect(pending).toEqual(agreedTake(parsed.dicts))
            expect(pending).toBeGreaterThan(toNano('1000'))
            total += pending
            // the old record's bits and refs come through as they were
            const o = oldRecord.clone()
            const n = newRecord.clone()
            expect(n.loadBits(o.remainingBits).equals(o.loadBits(o.remainingBits))).toBe(true)
            expect(n.remainingRefs).toEqual(o.remainingRefs)
            while (o.remainingRefs > 0) expect(n.loadRef().equals(o.loadRef())).toBe(true)
        }

        // and the released getters read it: every field as it was, and the pool's pending take
        const state = await treasury.getTreasuryState()
        expect(state.totalCoins).toEqual(before.totalCoins)
        expect(state.instantMint).toBe(true)
        expect(state.governor.toString()).toEqual(extBefore.governor.toString())
        expect(state.halter.toString()).toEqual(extBefore.halter.toString())
        expect(await treasury.getPendingTake()).toEqual({
            pendingTake: total - (total * governanceFee) / 65535n,
            deciding: false,
        })
        for (const round of oldRecords.keys()) {
            const p = await treasury.getParticipation(round)
            expect(p.staked?.size).toBeGreaterThan(0)
        }
    })

    it('should rewrite the records in every state, ready_to_burn and burning included', async () => {
        const participations = Dictionary.empty(Dictionary.Keys.BigUint(32), previousParticipationValue)
        const expected = new Map<bigint, bigint>()
        const states = [
            ParticipationState.Open,
            ParticipationState.Distributing,
            ParticipationState.Staked,
            ParticipationState.Validating,
            ParticipationState.Held,
            ParticipationState.Recovering,
            ParticipationState.ReadyToBurn,
            ParticipationState.Burning,
        ]
        for (const [i, state] of states.entries()) {
            const round = 1_800_000_000n + BigInt(i) * 65536n
            const accrued = requestsOf(state === ParticipationState.Distributing ? 3 : 0, BigInt(i) * 10n + 1n)
            const staked = requestsOf(state === ParticipationState.Open ? 0 : 2, BigInt(i) * 10n + 2n)
            const recovering = requestsOf(state >= ParticipationState.Held ? 2 : 0, BigInt(i) * 10n + 3n)
            // a decision's accepted loans have not entered accrued yet, so they are not counted
            const accepted = Dictionary.empty(Dictionary.Keys.Buffer(52), requestDictionaryValue)
            if (state === ParticipationState.Distributing) {
                accepted.set(Buffer.alloc(52, 7), must(requestsOf(1, 99n).dict.values()[0]))
            }
            const requests = requestsOf(state === ParticipationState.Open ? 2 : 0, BigInt(i) * 10n + 4n)
            const sorted = Dictionary.empty(Dictionary.Keys.BigUint(120), sortedDictionaryValue)
            participations.set(round, {
                state,
                size: 4n,
                sorted,
                requests: requests.dict,
                accepted: accepted.size > 0 ? beginCell().storeDictDirect(accepted).endCell() : null,
                accrued: accrued.dict.size > 0 ? accrued.cell : null,
                staked: staked.dict,
                recovering: recovering.dict,
                totalStaked: toNano('1000000'),
                totalRecovered: 0n,
                currentVsetHash: BigInt(i) + 1n,
                stakeHeldFor: 32768n,
                stakeHeldUntil: round + 40000n,
            })
            const owing = state > ParticipationState.Open && state < ParticipationState.ReadyToBurn
            expected.set(round, owing ? accrued.sum + staked.sum + recovering.sum : 0n)
        }
        const data = liveWith(participations)
        const governanceFee = BigInt(parseOldRoot(data).loanConfig.beginParse().loadUint(16))
        const { blockchain, treasury, governor } = await stand(data)

        const result = await upgradeToReleased(blockchain, treasury, governor)
        expectTreasurySucceeded(result.transactions)
        expect(await readCodeHash(blockchain, treasuryAddress)).toEqual(treasuryCode.hash().toString('hex'))

        const state = await treasury.getTreasuryState()
        let owingTotal = 0n
        for (const [round, pending] of expected) {
            const p = must(state.participations.get(round))
            expect([round, p.pendingTake]).toEqual([round, pending])
            const owing = (p.state ?? 0) > ParticipationState.Open && (p.state ?? 0) < ParticipationState.ReadyToBurn
            if (owing) owingTotal += pending
            // the released unpack_participation reads every record to its end
            expect((await treasury.getParticipation(round)).state).toEqual(p.state)
        }
        expect(owingTotal).toBeGreaterThan(0n)
        expect(await treasury.getPendingTake()).toEqual({
            pendingTake: owingTotal - (owingTotal * governanceFee) / 65535n,
            deciding: true, // one round is distributing
        })
    })

    it('should fit one transaction for the largest participation the auction allows', async () => {
        // The auction keeps at most 100 requests a round (request_loan caps max_validators at 100) and at
        // most 8 participations. The largest participation is a round of 100 loans; the bound is every one
        // of 8 participations owing with 100 loans each.
        const live = Dictionary.empty(Dictionary.Keys.BigUint(32), previousParticipationValue)
        const one = requestsOf(100, 1n)
        live.set(1_800_000_000n, {
            state: ParticipationState.Staked,
            size: 100n,
            staked: one.dict,
            totalStaked: toNano('100000000'),
            currentVsetHash: 1n,
            stakeHeldFor: 32768n,
            stakeHeldUntil: 1_800_040_000n,
        })
        const largest = await stand(liveWith(live))
        const a = await upgradeToReleased(largest.blockchain, largest.treasury, largest.governor)
        expectTreasurySucceeded(a.transactions)
        expect(
            must((await largest.treasury.getTreasuryState()).participations.get(1_800_000_000n)).pendingTake,
        ).toEqual(one.sum)
        const gasOne = gasUsed(a)

        const full = Dictionary.empty(Dictionary.Keys.BigUint(32), previousParticipationValue)
        let sum = 0n
        for (let i = 0; i < 8; i++) {
            const loans = requestsOf(100, BigInt(i) + 1n)
            sum += loans.sum
            full.set(1_800_000_000n + BigInt(i) * 65536n, {
                state: i % 2 === 0 ? ParticipationState.Staked : ParticipationState.Recovering,
                size: 100n,
                staked: i % 2 === 0 ? loans.dict : undefined,
                recovering: i % 2 === 0 ? undefined : loans.dict,
                totalStaked: toNano('100000000'),
                currentVsetHash: 1n,
                stakeHeldFor: 32768n,
                stakeHeldUntil: 1_800_040_000n,
            })
        }
        const bound = await stand(liveWith(full))
        const b = await upgradeToReleased(bound.blockchain, bound.treasury, bound.governor)
        expectTreasurySucceeded(b.transactions)
        let migrated = 0n
        for (const p of (await bound.treasury.getTreasuryState()).participations.values())
            migrated += p.pendingTake ?? 0n
        expect(migrated).toEqual(sum)
        const gasAll = gasUsed(b)
        console.info(
            'migrator gas: %s with one round of 100 loans, %s with 8 rounds of 100 loans (limit 1000000)',
            gasOne.toString(),
            gasAll.toString(),
        )
        expect(gasAll).toBeLessThan(1_000_000n)
        // what the governor attached and the transaction did not burn comes back to it, in gas_excess
        const excess = b.transactions.find(
            (t) => t.inMessage?.info.type === 'internal' && bodyOp(op.gasExcess)(t.inMessage.body),
        )
        const info = excess?.inMessage?.info
        expect(info?.type === 'internal' && info.dest.equals(bound.governor)).toBe(true)
        const back = info?.type === 'internal' ? info.value.coins : 0n
        console.info(
            'of the 1 GRAM attached to the 8 x 100 upgrade, %s GRAM came back',
            (Number(back) / 1e9).toFixed(4),
        )
        expect(back).toBeGreaterThan(toNano('0.5'))
    })

    it('should revert the whole upgrade while a deposit bill is outstanding', async () => {
        const participations = Dictionary.empty(Dictionary.Keys.BigUint(32), previousParticipationValue)
        const data = liveWith(participations, 1n)
        const { blockchain, treasury, governor } = await stand(data)
        const result = await upgradeToReleased(blockchain, treasury, governor)
        expect(result.transactions).toHaveTransaction({ to: treasuryAddress, success: false, exitCode: 0xa001 })
        expect(await readCodeHash(blockchain, treasuryAddress)).toEqual(mainnetCode.hash().toString('hex'))
        expect((await readStorage(blockchain, treasuryAddress)).equals(data)).toBe(true)
    })

    it('should restore the previous layout byte for byte with the reverse migrator', async () => {
        const { blockchain, treasury, governor } = await stand()
        await upgradeToReleased(blockchain, treasury, governor)
        expect((await readStorage(blockchain, treasuryAddress)).equals(mainnetData)).toBe(false)

        const back = await treasury.sendUpgradeCode(blockchain.sender(governor), {
            value: toNano('1'),
            newCode: mainnetCode,
            migrateCode: reverseCode,
        })
        expectTreasurySucceeded(back.transactions)
        expect(await readCodeHash(blockchain, treasuryAddress)).toEqual(mainnetCode.hash().toString('hex'))
        expect((await readStorage(blockchain, treasuryAddress)).equals(mainnetData)).toBe(true)
        // the code before reads it as it always did
        const state = await treasury.getTreasuryState()
        expect(state.instantMint).toBe(true)
        expect(state.participations.size).toEqual(2)

        // and the reverse migrator refuses to run against the old layout a second time
        const again = await treasury.sendUpgradeCode(blockchain.sender(governor), {
            value: toNano('1'),
            newCode: mainnetCode,
            migrateCode: reverseCode,
        })
        expect(again.transactions).toHaveTransaction({ to: treasuryAddress, success: false })
        expect((await readStorage(blockchain, treasuryAddress)).equals(mainnetData)).toBe(true)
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
            migrateCode: migratorCode,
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

    it('should refuse to run the migration a second time', async () => {
        const { blockchain, treasury, governor } = await stand()
        await upgradeToReleased(blockchain, treasury, governor)
        const dataAfterFirst = await readStorage(blockchain, treasuryAddress)

        // The guard is the end_parse() in the migrator, not a flag: a second pass asks for the
        // instant_mint bit where none is left.
        const again = await upgradeToReleased(blockchain, treasury, governor)
        expect(again.transactions).toHaveTransaction({ to: treasuryAddress, success: false })
        expect((await readStorage(blockchain, treasuryAddress)).equals(dataAfterFirst)).toBe(true)
    })

    // ---------------------------------------------------------------------------------------------
    // The dry run in scripts/upgradeCode.ts. It replays the upgrade against live state and shows the
    // operator a field-level diff before they sign. A wrong diff would be worse than none, so it is
    // tested against the same real mainnet fixtures.
    // ---------------------------------------------------------------------------------------------

    it('should show a dry-run diff of exactly what the migration changes', async () => {
        const { governor } = await stand()
        const result = await dryRunUpgrade({
            address: treasuryAddress,
            currentCode: mainnetCode,
            currentData: mainnetData,
            newCode: treasuryCode,
            migrateCode: migratorCode,
            governor,
            returnExcess: governor,
        })

        expect(result.ok).toBe(true)
        expect(result.after?.codeHash).toEqual(treasuryCode.hash().toString('hex'))
        expect(result.after?.dataHash).not.toEqual(result.before.dataHash)

        // each live round's pending take, set to the sum of its loans' min_payment, and the new getter;
        // nothing else moves, instant_mint included (true before, the getter's constant after)
        const old = parseOldRoot(mainnetData)
        const governanceFee = BigInt(old.loanConfig.beginParse().loadUint(16))
        const expected = new Map<string, string>()
        let total = 0n
        for (const [round, record] of records(old.participations)) {
            const sum = agreedTake(parseRecord(record).parsed.dicts)
            total += sum
            expected.set(`participation ${round.toString()} pending_take`, sum.toString())
        }
        expected.set('pending_take', (total - (total * governanceFee) / 65535n).toString())
        // the seat fee fields the new code appends to get_treasury_state: no fee, no recipient yet
        expected.set('seat_fee', '0')
        expected.set('seat_fee_recipient', 'none')
        // since the seat fee auction get_treasury_state returns 0 at min_efficiency's index (28), and the
        // same 24 bits as the pool floor rate, appended at 34; the seat fee slot is the minimum seat rate,
        // appended at 33, 0 on a loan config without the seat fee fields
        const minEfficiency = result.changes.find((c) => c.field === 'min_efficiency')?.before
        expect(minEfficiency).toMatch(/^[0-9]+$/)
        expected.set('min_efficiency', '0')
        expected.set('pool_floor_rate', minEfficiency ?? '')
        expected.set('min_seat_rate', '0')
        expect(result.changes.map((c) => c.field).sort()).toEqual([...expected.keys()].sort())
        for (const change of result.changes) {
            expect(change.after).toEqual(expected.get(change.field))
            if (change.field !== 'min_efficiency') expect(change.before).toMatch(/^absent/)
        }
        const before = new Map(result.before.fields)
        const after = new Map(result.after?.fields ?? [])
        expect(before.get('instant_mint')).toEqual('true')
        expect(after.get('instant_mint')).toEqual('true')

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
        })

        expect(result.ok).toBe(true)
        expect(result.changes).toEqual([])
        expect(result.before.fields.map((f) => f[0])).toContain('governance_fee')
        expect(result.before.fields.map((f) => f[0])).toContain('pending_take')
        expect(formatDryRun(result, makePalette(false))).toContain('no field changed')
    })

    it('should catch a forgotten migrator in the dry run', async () => {
        // Upgrading the deployed storage to the released code with no migrator leaves load_data() reading
        // the instant_mint bit as part of the next field, and the records one field short.
        const { governor } = await stand()
        const result = await dryRunUpgrade({
            address: treasuryAddress,
            currentCode: mainnetCode,
            currentData: mainnetData,
            newCode: treasuryCode,
            governor,
            returnExcess: governor,
        })

        expect(result.ok).toBe(false)
        expect(result.failure).toMatch(/upgrade would FAIL|compute phase skipped/)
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

        const { governor } = await stand()
        const result = await dryRunUpgrade({
            address: treasuryAddress,
            currentCode: mainnetCode,
            currentData: mainnetData,
            newCode: drainingCode,
            migrateCode: migratorCode,
            governor,
            returnExcess: governor,
        })
        expect(result.ok).toBe(false)
        expect(result.failure).toMatch(
            /upgrade would send [\d.]+ GRAM to the governor, more than the 1 GRAM it received/,
        )
    })

    it('should fail the dry run for a migrator that rewrites the root but leaves the records', async () => {
        // The released load_data() reads the root such a migrator leaves, so the upgrade itself succeeds:
        const { blockchain, treasury, governor } = await stand()
        const upgraded = await upgradeToReleased(blockchain, treasury, governor, rootOnlyCode)
        expectTreasurySucceeded(upgraded.transactions)
        // ...and the records, still without pending_take, are what the new code cannot read. The dry run
        // has to say so, not report the pending take as absent.
        const result = await dryRunUpgrade({
            address: treasuryAddress,
            currentCode: mainnetCode,
            currentData: mainnetData,
            newCode: treasuryCode,
            migrateCode: rootOnlyCode,
            governor,
            returnExcess: governor,
        })
        expect(result.ok).toBe(false)
        expect(result.failure).toMatch(/get_pending_take fails with exit code/)
        expect(result.failure).toMatch(/get_participation\(\d+\) fails with exit code/)
        expect(new Map(result.after?.fields ?? []).get('pending_take')).toMatch(/^FAILED/)
        expect(formatDryRun(result, makePalette(false))).toContain('Do not send this upgrade')
    })

    it('should pass the dry run when the excess returns to the governor, and fail it otherwise', async () => {
        const { governor } = await stand()
        const run = (returnExcess: Address | null) =>
            dryRunUpgrade({
                address: treasuryAddress,
                currentCode: mainnetCode,
                currentData: mainnetData,
                newCode: treasuryCode,
                migrateCode: migratorCode,
                governor,
                returnExcess,
            })

        expect((await run(governor)).ok).toBe(true)

        // null is addr_none: the treasury's send is skipped and the excess stays in it
        const none = await run(null)
        expect(none.ok).toBe(false)
        expect(none.failure).toMatch(/gas excess would not reach the governor \(skipped actions: 1, out messages: 0/)
        expect(formatDryRun(none, makePalette(false))).toContain('Do not send this upgrade')

        const other = await run(Address.parse('EQBvW8Z5huBkMJYdnfAEM5JqTNkuWX3diqYENkWsIL0XggGG'))
        expect(other.ok).toBe(false)
        expect(other.failure).toMatch(
            /gas excess would not reach the governor \(skipped actions: 0, out messages: 1 to /,
        )
    })

    it('should count every loan once when the upgrade lands inside a decision', async () => {
        // Two loans already in accrued, two still in accepted, as between two decide_loan_requests
        // messages. The migrator counts the accrued ones; the new code's decide_loan_requests adds the
        // accepted ones as they enter accrued.
        const round = 1_800_000_000n
        const request = (i: number, loan: bigint, accrue: bigint): Request => ({
            minPayment: (toNano('400') * (loan + accrue)) / loan + BigInt(i),
            borrowerRewardShare: 1799n,
            loanAmount: loan,
            accrueAmount: accrue,
            stakeAmount: toNano('50000'),
            requestFee: 0n,
            maxStake: 0n,
            newStakeMsg: beginCell().storeUint(i, 256).storeRef(beginCell().storeUint(i, 256)).endCell(),
        })
        const accrued = Dictionary.empty(Dictionary.Keys.BigUint(256), requestDictionaryValue)
        accrued.set(0x101n, request(1, toNano('700000'), toNano('100000')))
        accrued.set(0x102n, request(2, toNano('700000'), toNano('100000')))
        // accepted is keyed by accrual_key: room per GRAM of loan in 160 bits (all ones: uncapped), then
        // the borrower's address in 256
        const accepted = Dictionary.empty(Dictionary.Keys.Buffer(52), requestDictionaryValue)
        for (const [i, addr] of [0x201n, 0x202n].entries()) {
            const key = Buffer.concat([Buffer.alloc(20, 0xff), Buffer.from(addr.toString(16).padStart(64, '0'), 'hex')])
            const r = request(3 + i, toNano('700000'), 0n)
            r.minPayment = toNano('400') + BigInt(3 + i) // as bid; decide scales it
            accepted.set(key, r)
        }
        const leftover = toNano('200000')
        const participations = Dictionary.empty(Dictionary.Keys.BigUint(32), previousParticipationValue).set(round, {
            state: ParticipationState.Distributing,
            size: 4n,
            accrued: beginCell().storeDictDirect(accrued).endCell(),
            accepted: beginCell().storeDictDirect(accepted).endCell(),
            totalStaked: leftover, // decide's `available`
            totalRecovered: toNano('1400000'), // decide's `allocated`: the accepted loans
            currentVsetHash: 1n,
            stakeHeldFor: 32768n,
            stakeHeldUntil: round + 40000n,
        })
        let accruedBefore = 0n
        for (const r of accrued.values()) accruedBefore += r.minPayment
        const { blockchain, treasury, governor } = await stand(
            liveWith(participations, undefined, toNano('50000') * 4n),
            toNano('10000000'),
        )

        const upgraded = await upgradeToReleased(blockchain, treasury, governor)
        expectTreasurySucceeded(upgraded.transactions)
        expect(must((await treasury.getTreasuryState()).participations.get(round)).pendingTake).toEqual(accruedBefore)
        expect(await treasury.getPendingTake()).toMatchObject({ deciding: true })

        // the decision's next message, as the treasury sends it to itself
        const decide = internal({
            from: treasuryAddress,
            to: treasuryAddress,
            value: toNano('1'),
            body: beginCell().storeUint(op.decideLoanRequests, 32).storeUint(0, 64).storeUint(round, 32).endCell(),
        })
        const iter = await blockchain.sendMessageIter(decide, { allowParallel: true })
        let decided = false
        let processed = false
        for (let step = await iter.next(); !step.done && !processed; step = await iter.next()) {
            const tx = step.value
            if (tx.inMessage?.info.dest?.toString() !== treasuryAddress.toString()) continue
            const body = tx.inMessage.body
            const p = must((await treasury.getTreasuryState()).participations.get(round))
            if (bodyOp(op.decideLoanRequests)(body)) {
                decided = true
                expect(p.state).toEqual(ParticipationState.Distributing)
                const now = must(p.accrued)
                    .beginParse()
                    .loadDictDirect(Dictionary.Keys.BigUint(256), requestDictionaryValue)
                expect(now.size).toEqual(4)
                let sum = 0n
                for (const [addr, r] of now) {
                    sum += r.minPayment
                    if (addr === 0x201n || addr === 0x202n) {
                        // entered accrued in the new code, scaled to the accrued size
                        expect(r.accrueAmount).toBeGreaterThan(0n)
                        expect(r.minPayment).toEqual(
                            ((toNano('400') + (addr === 0x201n ? 3n : 4n)) * (r.loanAmount + r.accrueAmount)) /
                                r.loanAmount,
                        )
                    }
                }
                expect(p.pendingTake).toEqual(sum)
                expect(sum).toBeGreaterThan(accruedBefore)
            }
            if (bodyOp(op.processLoanRequests)(body)) {
                processed = true
                expect(p.state).toEqual(ParticipationState.Staked)
                let sum = 0n
                for (const r of p.staked?.values() ?? []) sum += r.minPayment
                expect(p.staked?.size).toEqual(4)
                expect(p.pendingTake).toEqual(sum)
            }
        }
        expect([decided, processed]).toEqual([true, true])
    })

    // Built at runtime so no control character ever appears inside a regex literal.
    const esc = String.fromCharCode(27)
    const stripAnsi = (text: string) => text.split(new RegExp(esc + '\\[[0-9;]*m', 'g')).join('')

    it('should colour the diff, and emit no escape codes when colour is off', async () => {
        const { governor } = await stand()
        const result = await dryRunUpgrade({
            address: treasuryAddress,
            currentCode: mainnetCode,
            currentData: mainnetData,
            newCode: treasuryCode,
            migrateCode: migratorCode,
            governor,
            returnExcess: governor,
        })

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
        const { governor } = await stand()
        const result = await dryRunUpgrade({
            address: treasuryAddress,
            currentCode: mainnetCode,
            currentData: mainnetData,
            newCode: treasuryCode,
            governor,
            returnExcess: governor,
        })
        expect(result.ok).toBe(false)
        expect(formatDryRun(result, makePalette(true))).toContain('\u001b[1;31m')
        expect(formatDryRun(result, makePalette(false)).includes(esc)).toBe(false)
    })

    it('should refuse a migrator that would corrupt storage, in the dry run', async () => {
        const { governor } = await stand()
        const result = await dryRunUpgrade({
            address: treasuryAddress,
            currentCode: mainnetCode,
            currentData: mainnetData,
            newCode: treasuryCode,
            migrateCode: beginCell().storeUint(0xdeadbeef, 32).endCell(),
            governor,
            returnExcess: governor,
        })

        expect(result.ok).toBe(false)
        expect(result.after).toBeUndefined()
        expect(result.changes).toHaveLength(0)
    })
})

// a value the test knows is there; fails the test rather than asserting it with `!`
function must<T>(value: T | undefined | null): T {
    if (value == null) throw new Error('expected a value')
    return value
}
