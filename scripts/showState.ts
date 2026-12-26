import { Address, Cell, CellType, Dictionary } from '@ton/core'
import { NetworkProvider } from '@ton/blueprint'
import { TonClient } from '@ton/ton'
import { AuctionClose, ParticipationState, Request, Treasury } from '../wrappers/Treasury'
import { Parent } from '../wrappers/Parent'
import { makePalette, Palette } from '../wrappers/colors'

export async function run(provider: NetworkProvider) {
    const ui = provider.ui()
    const c = makePalette()

    const defaultTreasuryAddress =
        provider.network() === 'mainnet' ? 'EQCLyZHP4Xe8fpchQz76O-_RmUhaVc_9BAoGyJrwJrcbz2eZ' : ''
    const prompt = defaultTreasuryAddress
        ? `Enter the friendly address of the treasury (default: ${defaultTreasuryAddress})`
        : 'Enter the friendly address of the treasury'
    const addressString = (await ui.input(prompt)) || defaultTreasuryAddress
    const treasuryAddress = Address.parse(addressString)
    const treasury = provider.open(Treasury.createFromAddress(treasuryAddress))

    const treasuryState = await treasury.getTreasuryState()

    // The reads after get_treasury_state are independent of each other. With a toncenter API key
    // (blueprint.config.ts) they go out three at a time: blueprint does not retry a throttled call on a
    // keyed client, so the burst stays well under the key's ten calls a second. Without a key toncenter
    // answers one call a second and blueprint retries a throttled call only three times, so they go one
    // at a time as they always did.
    const read = limiter(hasApiKey(provider) ? 3 : 1)
    const collectionKeys: bigint[] = []
    const openKeys: bigint[] = []
    for (const key of treasuryState.participations.keys()) {
        const participation = treasuryState.participations.get(key)
        if (participation != null && participation.state !== ParticipationState.Open) {
            collectionKeys.push(key)
        } else if (participation != null) {
            openKeys.push(key)
        }
    }
    const parentAddress = treasuryState.parent
    const [balance, maxBurnableTokens, surplus, fees, pendingTake, jettonData, collectionAddressList, closeList] =
        await Promise.all([
            read(() => treasury.getBalance()),
            read(() => treasury.getMaxBurnableTokens()),
            read(() => treasury.getSurplus()),
            read(() => treasury.getTreasuryFees(0n)),
            read(() => treasury.getPendingTake()),
            parentAddress != null
                ? read(() => provider.open(Parent.createFromAddress(parentAddress)).getJettonData())
                : Promise.resolve(null),
            Promise.all(collectionKeys.map((key) => read(() => treasury.getCollectionAddress(key)))),
            Promise.all(openKeys.map((key) => read(() => treasury.getAuctionClose(key)))),
        ])
    const collectionAddresses = new Map<bigint, Address>(
        collectionKeys.map((key, i) => [key, collectionAddressList[i]]),
    )
    const auctionCloses = new Map<bigint, AuctionClose>(openKeys.map((key, i) => [key, closeList[i]]))

    // What reserve_tokens and burn_tokens actually spend from, mirrored here so the number on screen is
    // the one the contract uses. It deliberately does not subtract total_staking: that would hide
    // instant unstakes the treasury would in fact pay. fee::treasury_storage is 10 GRAM.
    const treasuryStorageFee = 10_000_000_000n
    // Clamped, exactly as get_max_burnable_tokens is: total_request_fees still counts a fee whose
    // proxy_new_stake half has already been sent, so mid-round this can go below zero.
    const requestFees = treasuryState.totalRequestFees > 0n ? treasuryState.totalRequestFees : 0n
    const rawAvailable = balance - treasuryStorageFee - treasuryState.totalBorrowersStake - requestFees
    const availableTon = rawAvailable > 0n ? rawAvailable : 0n

    // Share of all outstanding hGRAM that could leave right now.
    const liquidityRatio =
        treasuryState.totalTokens > 0n ? Number(maxBurnableTokens) / Number(treasuryState.totalTokens) : 0

    const walletCode = jettonData != null ? jettonData[4] : null

    const exchangeRate = Number(treasuryState.totalCoins) / Number(treasuryState.totalTokens)

    // Consumers should call computeApy() from @hipo-finance/sdk rather than copy this. This script
    // deliberately does not: the SDK is derived FROM this repository -- it follows whatever shape
    // get_treasury_state grows into -- so depending on it here would point the dependency backwards
    // and make the contract's own tooling lag its downstream. It also reads this repo's
    // TreasuryConfig, not the SDK's. If the two ever disagree, this one is right by construction.
    //
    // The interval the rate pair actually grew over, which is not the same as a round length: the
    // window spans two barrier releases, so in steady state it is about two rounds, and it widens
    // further across rounds where nothing was lent. Dividing by a nominal round length instead would
    // report an unchanged APY for a pool whose true rate of growth had halved -- and would now be
    // out by a factor of two on top of that.
    const duration = Number(treasuryState.windowDuration)
    const apyPercent = apyOver(treasuryState.previousRate, treasuryState.currentRate, duration)
    // The last release alone: mid_rate at mid_round to current_rate at last_settled_round. Noisier than
    // the window, since one round chain can lend more than the other, which is why the published figure
    // is the window's.
    const lastRoundApyPercent = apyOver(
        treasuryState.midRate,
        treasuryState.currentRate,
        Number(treasuryState.lastSettledRound - treasuryState.midRound),
    )

    const testOnly = provider.network() !== 'mainnet'
    const proposedGovernorSlice = treasuryState.proposedGovernor?.beginParse()
    const proposedGovernorAcceptAfter = formatDate(proposedGovernorSlice?.loadUintBig(32) ?? 0n)
    const proposedGovernorAddress = proposedGovernorSlice?.loadAddress().toString({ testOnly })
    const proposedGovernorText = (proposedGovernorAddress ?? '') + ' ' + proposedGovernorAcceptAfter
    const roundsImbalancePercent = formatPercent((Number(treasuryState.roundsImbalance) + 1 + 256) / 512)
    const governanceFeePercent = formatPercent(Number(treasuryState.governanceFee) / 65535)
    const borrowerFeePercent = formatPercent(Number(treasuryState.borrowerFee) / 65535)

    console.info()
    console.info(c.bold('Treasury State'))
    console.info(c.grey('=============='))
    console.info('              %s %s GRAM', c.grey('total_coins:'), formatNano(treasuryState.totalCoins))
    console.info(
        '             %s %s hGRAM   %s %s',
        c.grey('total_tokens:'),
        formatNano(treasuryState.totalTokens),
        c.grey('Rate:'),
        c.green(formatExchangeRate(exchangeRate)),
    )
    console.info('            %s %s GRAM', c.grey('total_staking:'), formatNano(treasuryState.totalStaking))
    console.info('          %s %s hGRAM', c.grey('total_unstaking:'), formatNano(treasuryState.totalUnstaking))
    console.info('    %s %s GRAM', c.grey('total_borrowers_stake:'), formatNano(treasuryState.totalBorrowersStake))
    console.info('       %s %s GRAM', c.grey('total_request_fees:'), formatNano(treasuryState.totalRequestFees))
    console.info('                  %s %s', c.grey('deficit:'), formatDeficit(treasuryState.deficit, c))
    console.info('                  %s %s', c.grey('stopped:'), formatBoolean(treasuryState.stopped, c, false))
    // Always true since instant minting became the only mode; the getter keeps the slot.
    console.info('             %s %s', c.grey('instant_mint:'), formatBoolean(treasuryState.instantMint, c, true))
    // What a deposit is priced with: c coins mint c * total_tokens / (total_coins + pending_take).
    const depositRate = Number(treasuryState.totalCoins + pendingTake.pendingTake) / Number(treasuryState.totalTokens)
    console.info(
        '             %s %s GRAM   %s %s',
        c.grey('pending_take:'),
        formatNano(pendingTake.pendingTake),
        c.grey('Deposit rate:'),
        c.green(formatExchangeRate(depositRate)),
    )
    console.info(
        '                 %s %s',
        c.grey('deciding:'),
        pendingTake.deciding ? c.yellow('yes, deposits are refused until the round is decided') : 'no',
    )
    console.info()

    console.info('    %s', c.bold('APY'))
    console.info('    %s', c.grey('---'))
    // The window's three observations, oldest first. mid_rate is the one that makes the published
    // window two releases wide rather than one. Then the published APY, over the whole window, and the
    // last release alone.
    console.info(
        '            %s %s GRAM',
        c.grey('previous_rate:'),
        formatExchangeRate(Number(treasuryState.previousRate) / 1_000_000_000),
    )
    console.info(
        '                 %s %s GRAM',
        c.grey('mid_rate:'),
        formatExchangeRate(Number(treasuryState.midRate) / 1_000_000_000),
    )
    console.info(
        '             %s %s GRAM',
        c.grey('current_rate:'),
        formatExchangeRate(Number(treasuryState.currentRate) / 1_000_000_000),
    )
    console.info(
        '      %s %s   %s',
        c.grey('APY, 2-round window:'),
        c.green(apyPercent),
        c.grey('(previous -> current)'),
    )
    console.info(
        '          %s %s   %s',
        c.grey('APY, last round:'),
        c.green(lastRoundApyPercent),
        c.grey('(mid -> current)'),
    )
    console.info('          %s %s', c.grey('window_duration:'), formatDuration(duration))
    console.info(
        '                %s %s',
        c.grey('mid_round:'),
        treasuryState.midRound > 0n ? formatDate(treasuryState.midRound) : c.grey('never'),
    )
    console.info(
        '             %s %s',
        c.grey('last settled:'),
        treasuryState.lastSettledRound > 0n ? formatDate(treasuryState.lastSettledRound) : c.grey('never'),
    )
    console.info()

    // The auction: everything a borrower needs to price a bid, and the floors a bid must clear. All
    // of it is the protocol's; borrowers bid only a seat fee, loan and max_stake. Rates are in nanoGRAM
    // per GRAM lent in the treasury and shown here in GRAM per million lent, which is 1,000 times fewer.
    // -1 when the treasury predates the seat fee auction (its getter has no indices 33 and 34).
    const minSeatRate = treasuryState.minSeatRate ?? -1n
    console.info('    %s', c.bold('Auction'))
    console.info('    %s', c.grey('-------'))
    // The borrower's contractual share of every loan's reward, and therefore the pool's share.
    // Borrowers cannot bid it, so this is the number they have to read to price a bid at all --
    // setRewardShare.ts tells the operator to verify it here after changing it.
    console.info(
        '             %s %s %s',
        c.grey('reward_share:'),
        c.yellow(String(treasuryState.rewardShare)),
        c.grey(
            '(borrower ' +
                formatPercent(Number(treasuryState.rewardShare) / 65535) +
                ', pool ' +
                formatPercent(Number(65535n - treasuryState.rewardShare) / 65535) +
                ')',
        ),
    )
    // Of each borrower's contractual share of a round's reward, charged on top of the pool's take.
    // Zero disables it, floor included, so it is worth reading as on/off before reading as a rate.
    console.info(
        '             %s %s (%s of borrower reward)%s',
        c.grey('borrower_fee:'),
        treasuryState.borrowerFee === 0n
            ? Number(treasuryState.borrowerFee)
            : c.yellow(String(treasuryState.borrowerFee)),
        borrowerFeePercent,
        treasuryState.borrowerFee === 0n ? c.grey('  disabled') : '',
    )
    console.info(
        '           %s %s (%s)   %s',
        c.grey('governance_fee:'),
        Number(treasuryState.governanceFee),
        governanceFeePercent,
        c.grey("(of the pool's part of each loan's reward, to the governor)"),
    )
    // distribute lends a round at most (rounds_imbalance + 257) / 512 of the lendable GRAM plus what the
    // previous round staked, so with two round chains alternating, this is how far one may run ahead.
    console.info(
        '         %s %s (%s)   %s',
        c.grey('rounds_imbalance:'),
        Number(treasuryState.roundsImbalance),
        roundsImbalancePercent,
        c.grey('(the most one round may lend, of what both round chains hold)'),
    )
    // The pool floor rate: what every loan owes the pool at least, per GRAM lent. Since the measured floor it
    // is worked out from the last two measured rates (index 34), not set. A request stores it applied to its
    // loan as its min_payment.
    console.info(
        '          %s %s   %s',
        c.grey('pool_floor_rate:'),
        absentOr(treasuryState.poolFloorRate, (v) =>
            v > 0n ? c.yellow(perMillion(v) + ' GRAM per million lent') : c.grey('off'),
        ),
        c.grey('(from the measured rates; what every loan owes the pool at least)'),
    )
    // The auction floors and the loan size limits; the two limits are stored in whole GRAM. Each row of the
    // requests below shows its seat fee rate, the number min_seat_rate is compared with.
    const floor = (v: bigint | undefined, text: string) => ((v ?? 0n) > 0n ? c.yellow(text) : c.grey('off'))
    console.info(
        '        %s %s   %s',
        c.grey('min_request_stake:'),
        floor(treasuryState.minRequestStake, (treasuryState.minRequestStake ?? 0n).toLocaleString() + ' GRAM'),
        c.grey('(the minimum loan, whole GRAM: a bid asking less is refused)'),
    )
    console.info(
        '          %s %s   %s',
        c.grey('max_stake_limit:'),
        (treasuryState.maxStakeLimit ?? 0n) > 0n
            ? c.yellow((treasuryState.maxStakeLimit ?? 0n).toLocaleString() + ' GRAM')
            : c.grey('none'),
        c.grey('(the maximum stake, loan + top-up + collateral, whole GRAM: the stake ceiling is never above it)'),
    )
    // The least seat fee rate a normal bid may offer (set_seat_rate), and where every seat fee goes. A
    // bid's seat fee is stored in its request, so a change shows here at once but a request already
    // stored keeps its own: the rate column of each row below.
    console.info(
        '            %s %s   %s',
        c.grey('min_seat_rate:'),
        absentOr(treasuryState.minSeatRate, (v) =>
            v > 0n ? c.yellow(perMillion(v) + ' GRAM per million lent') : c.grey('off'),
        ),
        treasuryState.minSeatRate == null || treasuryState.minSeatRate < 0n
            ? ''
            : c.grey('(a normal bid below it is refused; fees go to ') +
                  c.cyan(treasuryState.seatFeeRecipient?.toString({ testOnly, bounceable: false }) ?? 'none') +
                  c.grey(')'),
    )
    console.info(
        '         %s %s GRAM   %s',
        c.grey('request_loan_fee:'),
        formatNano(fees.requestLoanFee),
        c.grey('(on top of the collateral, per request sent)'),
    )
    console.info()

    console.info('    %s', c.bold('Liquidity'))
    console.info('    %s', c.grey('---------'))
    console.info('                  %s %s GRAM', c.grey('balance:'), formatNano(balance))
    console.info(
        '            %s %s GRAM   %s',
        c.grey('available_ton:'),
        formatNano(availableTon),
        c.grey('(balance - 10 storage - borrowers stake - request fees)'),
    )
    console.info(
        '      %s %s hGRAM  %s%s%s',
        c.grey('max burnable tokens:'),
        formatNano(maxBurnableTokens),
        c.grey('('),
        formatPercent(liquidityRatio),
        c.grey(' of total_tokens instantly unstakeable)'),
    )
    console.info(
        '                  %s %s GRAM   %s%s%s',
        c.grey('surplus:'),
        formatNano(surplus),
        c.grey('(balance - min_coins, so min_coins = '),
        formatNano(balance - surplus),
        c.grey(' GRAM)'),
    )
    console.info()
    // Worth stating rather than leaving to be rediscovered from a confusing pair of numbers. Mid-round
    // these read near zero and that is correct: the stake is with the elector, not in the treasury.
    // And surplus is not a withdrawable amount — calculate_min_coins subtracts each staked round's
    // total_staked, so while rounds are in flight min_coins goes negative and surplus can exceed the
    // entire balance.
    console.info('    %s', c.grey('Instant unstake is paid from available_ton. While rounds are staked most GRAM sits'))
    console.info(
        '    %s',
        c.grey('with the elector, so a low figure here is normal rather than a shortfall. Surplus is'),
    )
    console.info('    %s', c.grey('a solvency margin, not a withdrawable balance: min_coins goes negative mid-round.'))
    console.info()

    console.info('    %s', c.bold('Current Parent'))
    console.info('    %s', c.grey('--------------'))
    console.info(
        '    %s    %s %s',
        treasuryState.parent != null ? c.cyan(treasuryState.parent.toString({ testOnly })) : treasuryState.parent,
        c.grey('wallet code:'),
        walletCode != null ? formatCode(walletCode, c) : walletCode,
    )
    console.info()

    console.info('    %s', c.bold('Old Parents'))
    console.info('    %s', c.grey('-----------'))
    if (treasuryState.oldParents.size > 0) {
        for (const key of treasuryState.oldParents.keys()) {
            console.info(
                '    %s',
                c.cyan(Address.parseRaw('0:' + key.toString(16).padStart(64, '0')).toString({ testOnly })),
            )
        }
    } else {
        console.info('    %s', c.grey('(none)'))
    }
    console.info()

    console.info('    %s', c.bold('Collection Codes'))
    console.info('    %s', c.grey('----------------'))
    for (const key of treasuryState.collectionCodes.keys()) {
        console.info('    %s: %s', key.toString().padStart(10), formatCode(treasuryState.collectionCodes.get(key), c))
    }
    console.info()

    console.info('    %s', c.bold('Bill Codes'))
    console.info('    %s', c.grey('----------'))
    for (const key of treasuryState.billCodes.keys()) {
        console.info('    %s: %s', key.toString().padStart(10), formatCode(treasuryState.billCodes.get(key), c))
    }
    console.info()

    console.info('    %s', c.bold('Loan Codes'))
    console.info('    %s', c.grey('----------'))
    for (const key of treasuryState.loanCodes.keys()) {
        console.info('    %s: %s', key.toString().padStart(10), formatCode(treasuryState.loanCodes.get(key), c))
    }
    console.info()

    console.info('    %s', c.bold('Governor'))
    console.info('    %s', c.grey('--------'))
    console.info('                   %s %s', c.grey('halter:'), c.cyan(treasuryState.halter.toString({ testOnly })))
    console.info('                 %s %s', c.grey('governor:'), c.cyan(treasuryState.governor.toString({ testOnly })))
    console.info(
        '        %s %s',
        c.grey('proposed_governor:'),
        proposedGovernorAddress != null ? c.yellow(proposedGovernorText) : proposedGovernorText,
    )
    console.info()

    if (treasuryState.participations.size == 0) {
        console.info(c.grey('No Participations'))
        console.info()
    }

    for (const key of treasuryState.participations.keys()) {
        const participation = treasuryState.participations.get(key)
        if (participation == null) {
            continue
        }
        console.info(c.bold(`Participation ${key.toString()}`))
        console.info(c.grey('========================'))
        console.info('            %s %s', c.grey('round_since:'), formatDate(key))
        console.info('                  %s %s', c.grey('state:'), formatState(participation.state, c))
        // An open round shows its book, sorted and requests, which the decision empties. Every other round
        // shows its loans instead, which an open round does not have yet.
        const open = participation.state === ParticipationState.Open
        if (open) {
            // sorted is keyed by rank, and each key holds a bucket of every request tied at it, so its own
            // size counts ranks. Both are shown, so a tie reads as one rather than as a missing request.
            const ranks = participation.sorted?.size ?? 0
            let ranked = 0
            for (const bucket of participation.sorted?.values() ?? []) {
                ranked += bucket.size
            }
            console.info(
                '                 %s %s',
                c.grey('sorted:'),
                participation.sorted == null
                    ? ''
                    : `${String(ranked)} in ${String(ranks)} rank${ranks === 1 ? '' : 's'}`,
            )
            console.info('               %s %s', c.grey('requests:'), participation.requests?.size ?? '')
            showAuctionClose(auctionCloses.get(key), c)
        } else {
            const collectionAddress = collectionAddresses.get(key)
            console.info('                 %s %s', c.grey('staked:'), participation.staked?.size ?? '')
            console.info('           %s %s GRAM', c.grey('total_staked:'), formatNano(participation.totalStaked ?? 0n))
            console.info('       %s %s', c.grey('stake_held_until:'), formatDate(participation.stakeHeldUntil ?? 0n))
            console.info(
                '           %s %s',
                c.grey('pending_take:'),
                formatNano(participation.pendingTake ?? 0n) + ' GRAM',
            )
            console.info('     %s %s', c.grey('collection address:'), c.cyan(String(collectionAddress)))
        }
        console.info()

        // An open round's book, best-ranked first.
        if (open && participation.requests != null && participation.requests.size > 0) {
            console.info('    %s', c.bold('Requests'))
            console.info('    %s', c.grey('--------'))
            showRequests(participation.requests, testOnly, c, minSeatRate, rankOrder(participation.sorted))
            console.info()
        }

        if (participation.staked != null && participation.staked.size > 0) {
            console.info('    %s', c.bold('Staked'))
            console.info('    %s', c.grey('--------'))
            showRequests(participation.staked, testOnly, c, minSeatRate, [], true)
            console.info()
        }
    }
}

// What request_loan lets in for an open round right now, from get_auction_close and this machine's
// clock: bids and revisions before the close (four hours before participate_since, moved later by a late
// bid), and nothing from the close on.
// The contract compares with the time of the block that takes the message, so near a boundary a message
// sent now may land on the other side of it.
function showAuctionClose(auction: AuctionClose | undefined, c: Palette) {
    const label = c.grey('auction:')
    if (auction == null) {
        return
    }
    if (auction.status !== 1n) {
        // An open participation that is not the next round's: request_loan refuses every message for it.
        console.info('                %s %s', label, c.red('closed: not the next round, no request lands'))
        return
    }
    const now = BigInt(Math.floor(Date.now() / 1000))
    const ps = auction.participateSince
    const close = auction.close < ps ? auction.close : ps
    const extended = auction.close > auction.baseClose
    const left = (t: bigint) => c.grey('(in ' + formatDuration(Number(t - now)) + ')')
    if (now < close) {
        console.info(
            '                %s %s %s %s',
            label,
            c.green('open for bids until'),
            formatDate(close),
            left(close),
        )
    } else if (now < ps) {
        console.info(
            '                %s %s %s %s',
            label,
            c.yellow('closed: no request lands until'),
            formatDate(ps),
            left(ps),
        )
    } else {
        console.info('                %s %s', label, c.red('closed: participate_since has passed, nothing lands'))
    }
    console.info(
        '             %s %s%s',
        c.grey('base_close:'),
        formatDate(auction.baseClose),
        extended ? c.yellow('   extended to ' + formatDate(auction.close) + ' by late bids') : '',
    )
    console.info('      %s %s', c.grey('participate_since:'), formatDate(ps))
}

// The order decide_loan_requests serves the round's requests in: the highest sort key first, and inside a
// bucket of tied keys the smaller address first, as its udict_get_max / udict_delete_get_min do.
function rankOrder(sorted: Dictionary<bigint, Dictionary<bigint, unknown>> | undefined): bigint[] {
    const order: bigint[] = []
    for (const key of [...(sorted?.keys() ?? [])].sort((a, b) => (a > b ? -1 : a < b ? 1 : 0))) {
        const bucket = sorted?.get(key)
        order.push(...[...(bucket?.keys() ?? [])].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)))
    }
    return order
}

// The order the auction would rank these requests in, for a list the treasury keeps no sorted dict for
// (staked, recovering): the bid's request_sort_key, highest first, and the smaller address first
// on a tie, exactly as rankOrder reads an open round. Built from the bid, so a decided loan's scaled
// min_payment does not lift it above where it ranked.
function bidOrder(dict: Dictionary<bigint, Request>, minSeatRate: bigint): bigint[] {
    const keyed = dict.keys().map((address) => {
        const request = dict.get(address)
        return {
            address,
            key: request == null ? -1n : minSeatRate < 0n ? legacyBidSortKey(request) : bidSortKey(request),
        }
    })
    keyed.sort((a, b) =>
        a.key !== b.key ? (a.key > b.key ? -1 : 1) : a.address < b.address ? -1 : a.address > b.address ? 1 : 0,
    )
    return keyed.map((k) => k.address)
}

// order lists the keys to show first, in that order; any key it misses follows in rank order. With no
// order given, which is every list but an open round's requests, the whole list is in rank order.
function showRequests(
    dict: Dictionary<bigint, Request>,
    testOnly: boolean,
    c: Palette,
    minSeatRate: bigint,
    order: bigint[] = [],
    decided = false,
) {
    if (dict.size > 0) {
        const first = order.filter((k) => dict.has(k))
        const rest = bidOrder(dict, minSeatRate).filter((k) => !first.includes(k))
        for (const req of [...first, ...rest]) {
            const request = dict.get(req)
            // No share or fee here: both are the protocol's, snapshotted from reward_share and borrower_fee
            // above, so every request in a round carries the same two. The seat fee is shown: a request
            // keeps the one it stated, so requests in one list can differ after set_seat_fee.
            // Whole GRAM, right-aligned, so the columns line up down the list: the fractions are noise at
            // these sizes. A max of 0 is no cap, and a request stored before the stake-cap release has none.
            const maxStake = request?.maxStake ?? 0n
            // rate is what the auction ranks the bid on: its seat fee per GRAM lent, in GRAM per million, and
            // what min_seat_rate is compared with. Red when below a minimum that is on: a request stored
            // before it, or one the minimum now refuses if it is sent again. min is the pool floor
            // of the loan. A decided list (decided) rounds the rate up: a tail fill stores its seat fee rounded
            // down, so its rate can read up to 1 nanoGRAM per GRAM below the bid, and rounding up keeps a bid
            // at or above the minimum from reading below it. The rate may then read 0.001 per million above
            // the floor-rounded figure the Requests list showed. A treasury before the seat fee auction shows
            // the old bid columns instead.
            if (minSeatRate < 0n) {
                const eff = request == null ? 0n : legacyBidEfficiency(request)
                console.info(
                    '        eff: %s   min: %s   loan: %s   max: %s   stake: %s   seat: %s   borrower: %s',
                    String(eff).padStart(4),
                    formatWhole(request?.minPayment ?? 0n).padStart(6),
                    formatWhole(request?.loanAmount ?? 0n).padStart(9),
                    (maxStake > 0n ? formatWhole(maxStake) : 'none').padStart(9),
                    formatWhole(request?.stakeAmount ?? 0n).padStart(6),
                    formatNano(request?.seatFee ?? 0n).padStart(3),
                    c.cyan(Address.parseRaw('0:' + req.toString(16).padStart(64, '0')).toString({ testOnly })),
                )
                continue
            }
            const rate = request == null ? 0n : bidRate(request, decided)
            const rateText = perMillion(rate).padStart(9)
            console.info(
                '        rate: %s   floor: %s   loan: %s   max: %s   stake: %s   seat: %s   borrower: %s',
                minSeatRate > 0n && rate < minSeatRate ? c.red(rateText) : rateText,
                formatWhole(request?.minPayment ?? 0n).padStart(6),
                formatWhole(request?.loanAmount ?? 0n).padStart(9),
                (maxStake > 0n ? formatWhole(maxStake) : 'none').padStart(9),
                formatWhole(request?.stakeAmount ?? 0n).padStart(6),
                formatNano(request?.seatFee ?? 0n).padStart(3),
                c.cyan(Address.parseRaw('0:' + req.toString(16).padStart(64, '0')).toString({ testOnly })),
            )
        }
    }
}

// The seat fee stored for the loan. Since the December 2026 bundle (bd1bec3c) a top-up is share-only: the
// treasury keeps the bid's seat fee on the loan as it was, so the stored fee is the bid, or for a tail fill
// the bid scaled down to the part lent, at the same rate. (The code before the bundle scaled the fee by
// (loan + accrue) / loan; no loan decided under it is left.)
function bidSeatFee(request: Request): bigint {
    return request.seatFee ?? 0n
}

// The bid's seat fee rate, in nanoGRAM per GRAM lent, rounded down, or up when roundUp (see showRequests).
function bidRate(request: Request, roundUp = false): bigint {
    if (request.loanAmount <= 0n) {
        return 0n
    }
    const scaled = bidSeatFee(request) * 1_000_000_000n
    return roundUp ? (scaled + request.loanAmount - 1n) / request.loanAmount : scaled / request.loanAmount
}

// The whole of request_sort_key, as utils.fc builds it: the seat fee rate in the top 40 bits, as
// floor(fee × 2^48 / loan), then the loan amount's complement, so the smaller loan ranks first on a tie.
function bidSortKey(request: Request): bigint {
    const loan = request.loanAmount > 0n ? request.loanAmount : 1n
    return (((bidSeatFee(request) << 48n) / loan) << 80n) + ((1n << 80n) - loanRound(request))
}

// The ranking of a treasury before the seat fee auction, which bid min_payment: its efficiency, the
// top 24 bits of the key, computed as utils.fc did, min_payment and loan rounded down to units of 2^30
// and 2^40 nanoGRAM, and the pool's share below it.
function legacyBidEfficiency(request: Request): bigint {
    const minPaymentRound = legacyBidMinPayment(request) >> 30n
    const eff = (minPaymentRound * 1000n) / loanRound(request)
    const max = (1n << 24n) - 1n
    return eff > max ? max : eff
}

function legacyBidSortKey(request: Request): bigint {
    const treasuryShare = 65535n - request.borrowerRewardShare
    return (legacyBidEfficiency(request) << 96n) + (treasuryShare << 80n) + ((1n << 80n) - loanRound(request))
}

function legacyBidMinPayment(request: Request): bigint {
    const accrue = request.accrueAmount
    if (accrue > 0n && request.loanAmount > 0n) {
        const total = request.loanAmount + accrue
        return (request.minPayment * request.loanAmount + total - 1n) / total
    }
    return request.minPayment
}

// A rate in nanoGRAM per GRAM lent as GRAM per million lent, which is the same number over 1,000.
function perMillion(rate: bigint): string {
    return `${(rate / 1000n).toString()}.${(rate % 1000n).toString().padStart(3, '0')}`
}

// -1 is what the wrapper reads from a treasury that predates the field.
function absentOr(v: bigint | undefined, show: (v: bigint) => string): string {
    return v == null || v < 0n ? 'absent (treasury predates the seat fee auction)' : show(v)
}

function loanRound(request: Request): bigint {
    const round = request.loanAmount >> 40n
    return round < 1n ? 1n : round
}

// Annualised growth from one rate to another over seconds, '' when either is missing or the span is not
// positive (a treasury that has not settled two releases yet).
function apyOver(from: bigint, to: bigint, seconds: number): string {
    if (from <= 0n || to <= 0n || seconds <= 0) return ''
    const year = 365 * 24 * 60 * 60
    return formatPercent(Math.pow(Number(to) / Number(from), year / seconds) - 1)
}

function formatWhole(value: bigint): string {
    return (Number(value) / 1000000000).toLocaleString(undefined, { maximumFractionDigits: 0 })
}

function formatNano(value: bigint): string {
    return (Number(value) / 1000000000).toLocaleString(undefined, { maximumFractionDigits: 9 })
}

function formatPercent(amount: number): string {
    return amount.toLocaleString(undefined, { style: 'percent', maximumFractionDigits: 2 })
}

function formatExchangeRate(rate: number): string {
    return rate.toLocaleString(undefined, { maximumFractionDigits: 5 })
}

// Whole hours and minutes, because a round is ~18h and the interesting thing about this number is
// whether it is one round or several, not the seconds.
function formatDuration(seconds: number): string {
    const hours = Math.floor(seconds / 3600)
    const minutes = Math.floor((seconds % 3600) / 60)
    return `${String(hours)}h ${String(minutes)}m`
}

function formatDate(seconds: bigint): string {
    if (seconds === 0n) {
        return ''
    }
    return new Date(Number(seconds) * 1000).toLocaleString(undefined, {
        dateStyle: 'full',
        timeStyle: 'full',
    })
}

// A code cell as its hash. A library cell holds only the hash of the code a librarian publishes, so it shows
// that hash in yellow: the code runs only while the library stays published, and Hipo is moving off libraries.
export function formatCode(code: Cell | undefined, c: Palette): string {
    if (code == null) {
        return c.red('(missing)')
    }
    if (code.type === CellType.Library) {
        return c.yellow('library ' + code.bits.substring(8, 256).toString().toLowerCase())
    }
    return c.grey(code.hash().toString('hex'))
}

// A deficit is a loan loss the borrower's collateral could not cover, so any non-zero value is an
// incident rather than a statistic. It reads as plain "0 GRAM" the rest of the time.
function formatDeficit(value: bigint, c: Palette): string {
    if (value === 0n) {
        return '0 GRAM'
    }
    return c.redBold(formatNano(value) + ' GRAM  <-- UNRECOVERED LOAN LOSS, the treasury owes more than it holds')
}

function formatBoolean(value: boolean, c: Palette, goodIsTrue: boolean): string {
    const text = value ? 'Yes' : 'No'
    const good = value === goodIsTrue
    if (good) {
        return c.green(text)
    }
    return goodIsTrue ? c.yellow(text) : c.redBold(text)
}

function formatState(state: ParticipationState | undefined, c: Palette): string {
    if (state == null) {
        return c.red('undefined')
    }
    switch (state) {
        case ParticipationState.Open:
            return c.green('open')
        case ParticipationState.Distributing:
            return c.cyan('distributing')
        case ParticipationState.Staked:
            return c.yellow('staked')
        case ParticipationState.Validating:
            return c.yellow('validating')
        case ParticipationState.Held:
            return c.yellow('held')
        case ParticipationState.Recovering:
            return c.cyan('recovering')
        case ParticipationState.ReadyToBurn:
            return c.grey('ready_to_burn')
        case ParticipationState.Burning:
            return c.grey('burning')
    }
    return c.red('unknown')
}

// hasApiKey says whether the provider talks to toncenter with an API key, which blueprint takes from the
// network entry of blueprint.config.ts; `--mainnet` or `--testnet` on the command line bypasses that entry.
// TonClient keeps the key on its internal HTTP client, not on its public parameters, so this reads it there.
// If a later @ton/ton moves it, this says false and the reads go one at a time, the safe way.
function hasApiKey(provider: NetworkProvider): boolean {
    const api: unknown = provider.api()
    if (!(api instanceof TonClient)) {
        return false
    }
    const http = (api as unknown as { api?: { parameters?: { apiKey?: string } } }).api
    return (http?.parameters?.apiKey ?? '') !== ''
}

// limiter runs the calls it is given with at most `most` of them in flight; a finished call hands its slot
// straight to the next one waiting, so the limit holds however the calls interleave.
function limiter(most: number) {
    let active = 0
    const waiting: (() => void)[] = []
    return async <T>(call: () => Promise<T>): Promise<T> => {
        if (active < most) {
            active++
        } else {
            await new Promise<void>((resolve) => waiting.push(resolve))
        }
        try {
            return await call()
        } finally {
            const next = waiting.shift()
            if (next) {
                next()
            } else {
                active--
            }
        }
    }
}
