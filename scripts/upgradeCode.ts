import { Address, Cell } from '@ton/core'
import { Treasury } from '../wrappers/Treasury'
import { NetworkProvider, compile } from '@ton/blueprint'
import { dryRunUpgrade, formatDryRun } from '../wrappers/migrationDryRun'
import { makePalette } from '../wrappers/colors'
import { existsSync, readFileSync } from 'fs'
import { join } from 'path'

// Set this to the name of a migrator under wrappers/upgrade-code-test/ to run a one-off storage
// migration as part of this upgrade, or leave it null for an ordinary upgrade.
//
// The migrator is NOT deployed. It rides inside the upgrade message and the treasury executes it once,
// in the same transaction, before checking that the migrated storage still parses and still names the
// same governor. It is code, not data: it runs with the treasury's full authority. Read it before you
// sign, and read scripts/upgrade_treasury.md.
const migratorName: string | null = 'upgrade-code-test/SeatAuction' // null for an upgrade without a migration

// The migrators that carry the time guard, and the guard's two numbers: auction::base_close_before
// (4 hours) and the margin the migrators keep before it (1 hour), in seconds.
const seatAuctionMigrators = ['SeatAuction', 'StripSeatAuction']
const auctionBaseCloseBefore = 14400n
const seatAuctionGuardMargin = 3600n

// The config contract. Its data holds the blockchain config dictionary as its first ref, which is what
// the dry run needs: the migrators read config 15 and 34, and the built-in sandbox config is long past.
const configAddress = Address.parse('-1:5555555555555555555555555555555555555555555555555555555555555555')

export async function run(provider: NetworkProvider) {
    const ui = provider.ui()
    const c = makePalette()

    const newCode = await compile('Treasury')

    // Name and code are kept together so a migration is a single either-or, rather than two values
    // that could disagree about whether one is happening.
    //
    // Absent is deliberately undefined rather than an empty cell. The treasury runs anything present,
    // and an empty cell would be blessed as a continuation with no selector.
    const migrator = migratorName == null ? null : { name: migratorName, code: await compile(migratorName) }
    const migrateCode: Cell | undefined = migrator?.code

    console.info()
    console.info(c.bold('UPGRADING CODE'))
    console.info(c.grey('=============='))
    console.info('1. Update and rebase this repo before continuing to have the correct git hash after upgrade')
    console.info('2. Check upgrade_code in treasury.fc before proceeding')
    console.info('3. Check upgrade_data in treasury.fc before proceeding')
    console.info(c.grey('=============='))
    console.info()

    console.info('New code hash hex:      %s', c.cyan(newCode.hash().toString('hex')))
    console.info('New code hash base64:   %s', c.cyan(newCode.hash().toString('base64')))
    console.info()

    if (migrator == null) {
        console.info('Migration:              %s', c.green('none — this upgrade changes code only'))
        console.info()
    } else {
        // Anything below is executed by the treasury with full authority. Show it in full, every run,
        // so it is never something the operator scrolled past on the way to the code hash.
        const bang = c.yellowBold('!!')
        const bar = c.yellowBold('!'.repeat(80))
        console.info(bar)
        console.info(c.yellowBold('!! THIS UPGRADE CARRIES A ONE-OFF MIGRATION THAT WILL REWRITE TREASURY STORAGE'))
        console.info(bar)
        console.info('%s Migrator:            %s', bang, c.cyan(migrator.name))
        console.info('%s Migrator hash hex:   %s', bang, c.cyan(migrator.code.hash().toString('hex')))
        console.info('%s Migrator bytes:      %s', bang, String(migrator.code.toBoc().byteLength))
        console.info(bang)
        console.info('%s %s', bang, c.yellow('It is CODE, not data. The treasury runs it with full authority, once,'))
        console.info('%s %s', bang, c.yellow('inside this transaction. Publish this hash alongside the code hash, and'))
        console.info('%s %s', bang, c.yellow('have every signer review the source below, not only the code hash.'))
        console.info(bar)
        console.info()
        printMigratorSource(migrator.name)
    }

    const addressString = await ui.input('Enter the friendly address of the treasury')
    const treasuryAddress = Address.parse(addressString)
    const treasury = provider.open(Treasury.createFromAddress(treasuryAddress))

    const state = await treasury.getState()
    if (state.state.type != 'active') {
        console.info(c.redBold('Treasury account is not active'))
        return
    }
    console.info('  current code bytes: %s', state.state.code?.byteLength)
    console.info('  upgrade code bytes: %s', newCode.toBoc().byteLength)

    // Rehearse the whole upgrade against the account as it exists right now, and show what moves.
    // A migration is the one thing here that cannot be undone, so the operator should approve a diff
    // of real state rather than a description of intent.
    if (state.state.code == null || state.state.data == null) {
        console.info(c.redBold('Treasury account has no code or data on chain'))
        return
    }
    const liveState = await treasury.getTreasuryState()

    // The seat auction migrators refuse to run (exit 0xa102) from one hour before the base close of the
    // next round's bidding, which is participate_since - 4 h - 1 h of the round get_times names as next.
    // A multisig can execute whenever its last signer signs, so this is the time everyone must sign by.
    // migratorName is a compile path such as 'upgrade-code-test/SeatAuction', so match its last part.
    if (migrator != null && seatAuctionMigrators.includes(migrator.name.split('/').pop() ?? '')) {
        const times = await treasury.getTimes()
        const deadline = times.participateSince - auctionBaseCloseBefore - seatAuctionGuardMargin
        const now = BigInt(Math.floor(Date.now() / 1000))
        const at = (t: bigint) => new Date(Number(t) * 1000).toISOString().replace('.000Z', ' UTC')
        console.info()
        console.info(
            'Migrator time guard:    must execute before %s (participate_since %s less 4 h less 1 h)',
            c.cyan(at(deadline)),
            at(times.participateSince),
        )
        if (now < deadline) {
            console.info(
                '                        %s',
                c.green(`open, ${((deadline - now) / 60n).toString()} minutes left`),
            )
            console.info(
                '                        if it closes first, the next window opens at %s, when that round starts',
                at(times.nextRoundSince),
            )
        } else {
            console.info(
                '                        %s',
                c.redBold('CLOSED: the migrator would revert (0xa102).'),
            )
            // When the round starts, config 34 moves on and get_times names the round after it as next.
            console.info(
                '                        opens again at %s, when the next round starts and get_times names a new next round',
                c.cyan(at(times.nextRoundSince)),
            )
        }
    }

    // The excess goes to the governor read here, so the governor must still be the sender when the
    // message lands. A pending proposal could be accepted in between, by an order run just before this
    // one, and the excess would then go to the governor it replaced. Finish or cancel a handover first.
    if (liveState.proposedGovernor != null) {
        console.info(c.redBold('Aborted: a governor handover is pending. Accept or cancel it, then upgrade.'))
        return
    }
    // A signer whose address is known must be the governor: anyone else is refused by upgrade_code
    // anyway. A multisig sender has no address here, and the treasury checks it as the governor on chain.
    const signer = provider.sender().address
    if (signer != null && !signer.equals(liveState.governor)) {
        console.info(c.redBold('Aborted: the signer is not the governor (%s).'), liveState.governor.toString())
        return
    }
    // Where the excess is asked to go, for the dry run and for the real message alike.
    const returnExcess = liveState.governor

    // The live config, clock and balance, so the dry run sees the time guard and pays the refunds as the
    // chain would.
    const configState = await provider.provider(configAddress).getState()
    if (configState.state.type !== 'active' || configState.state.data == null) {
        console.info(c.redBold('Aborted: could not read the config contract, so the dry run cannot use the live config.'))
        return
    }
    const liveConfig = Cell.fromBoc(configState.state.data)[0].refs[0]

    console.info()
    console.info(c.grey('Replaying the upgrade against live state...'))
    const dryRun = await dryRunUpgrade({
        address: treasuryAddress,
        currentCode: Cell.fromBoc(state.state.code)[0],
        currentData: Cell.fromBoc(state.state.data)[0],
        newCode,
        migrateCode,
        governor: liveState.governor,
        returnExcess,
        config: liveConfig,
        now: Math.floor(Date.now() / 1000),
        balance: state.balance,
    })
    console.info()
    console.info(formatDryRun(dryRun, c))
    console.info()

    if (!dryRun.ok) {
        console.info(c.redBold('Aborted: the dry run says this upgrade would fail. Nothing was sent.'))
        return
    }

    if (migrator != null) {
        // A second, separate decision after the address is known, so confirming the upgrade and
        // confirming the migration are never the same keystroke.
        const confirmMigration = await ui.input(
            '\n\nA MIGRATION WILL RUN AND REWRITE STORAGE, exactly as shown in the diff above.' +
                '\nEnter the migrator hash hex shown earlier to confirm you have read both',
        )
        if (confirmMigration.trim().toLowerCase() !== migrator.code.hash().toString('hex')) {
            console.info(c.redBold('Migrator hash did not match. Aborted'))
            return
        }
    }

    // Shown before the confirmation, so whoever signs sees where the excess goes.
    console.info('\nExcess returns to the governor: %s', c.cyan(liveState.governor.toString()))

    const confirm = await ui.input('\n\nTo confirm the upgrade, enter yes in capital case')
    if (confirm !== 'YES') {
        console.info(c.red('Aborted'))
        return
    }

    // 1 GRAM, the value the dry run rehearses with. The seat auction migrator used 309,370 gas for 100
    // refunds (tests/SeatAuctionUpgrade.spec.ts), and it refuses more than 250; the refunds' forward fees
    // come from the balance, not from this value. What is left after the transaction's gas comes back: upgrade_data sends gas_excess with send::remaining_value to the
    // return address. That address is the governor, named here and not left to sendUpgradeCode's
    // default of the sender's own address: a multisig sender has none, so the default stored addr_none,
    // upgrade_data's send to it was dropped under send::ignore_errors, and the 2026-11-28 upgrade left
    // its 1 GRAM in the treasury as surplus. The governor is the only account that can send this
    // message, so it is the sender in effect whatever wallet signs it.
    await treasury.sendUpgradeCode(provider.sender(), {
        value: '1',
        newCode,
        migrateCode,
        returnExcess,
    })

    ui.write('Done')

    ui.write('\n Remember to log the upgrade date and time: ' + new Date().toISOString())
}

// Prints the migrator's source so the last thing the operator sees before signing is what will run,
// not a hash standing in for it.
function printMigratorSource(name: string) {
    const c = makePalette()
    const path = migratorSourcePath(name)
    if (!existsSync(path)) {
        // The operator's only signal that they are about to sign a migration whose source was never
        // put in front of them, so it is the loudest thing on the screen.
        console.info(c.redBold('WARNING: could not locate migrator source at ' + path))
        console.info(c.redBold('         Read it manually before signing.'))
        console.info()
        return
    }
    console.info(c.grey('---- ' + path + ' ----'))
    console.info(readFileSync(path, 'utf8'))
    console.info(c.grey('---- end of migrator source ----'))
    console.info()
}

// 'upgrade-code-test/SeatAuction' -> wrappers/upgrade-code-test/seat_auction.fc
function migratorSourcePath(name: string): string {
    const cut = name.lastIndexOf('/')
    const dir = cut === -1 ? '' : name.slice(0, cut)
    const base = name.slice(cut + 1)
    const snake = base.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()
    return join(__dirname, '..', 'wrappers', dir, snake + '.fc')
}
