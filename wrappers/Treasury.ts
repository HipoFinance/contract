import {
    Address,
    beginCell,
    Builder,
    Cell,
    Contract,
    contractAddress,
    ContractProvider,
    ContractState,
    Dictionary,
    DictionaryValue,
    Sender,
    SendMode,
    Slice,
    TupleBuilder,
} from '@ton/core'
import { op, tonValue } from './common'

export interface Times {
    currentRoundSince: bigint
    participateSince: bigint
    participateUntil: bigint
    nextRoundSince: bigint
    nextRoundUntil: bigint
    stakeHeldFor: bigint
}

/**
 * The soft close of a round's loan auction (docs/specs/2026-11-17-soft-close-four-hours.md).
 * status 0: the next round, nobody has bid yet; anyone may bid until participateSince, and a first
 *           bid at or after baseClose - 15 minutes sets the close to 15 minutes after it.
 * status 1: the next round, open; new bids and revisions of a standing request while
 *           now < min(close, participateSince), nothing after.
 * status 2: anything else; nobody may bid, and the times are 0.
 */
export interface AuctionClose {
    status: bigint
    close: bigint
    baseClose: bigint
    participateSince: bigint
}

export interface TreasuryFees {
    requestLoanFee: bigint
    depositCoinsFee: bigint
    unstakeAllTokensFee: bigint
}

export enum ParticipationState {
    Open,
    Distributing,
    Staked,
    Validating,
    Held,
    Recovering,
    ReadyToBurn,
    Burning,
}

export interface Request {
    /**
     * What the loan owes the pool at least. Since the measured floor it is the pool's take of the higher of
     * the last two measured rates applied to the loan (rounded up), 0 with no history; before it the governor's
     * pool floor rate, and before the seat fee auction the borrower's bid. A top-up leaves it as it is (the top-up is
     * share-only), and a tail fill stores ceil(m * L' / L). A loan decided before the share-only top-up
     * stored it scaled to loan + accrue.
     */
    minPayment: bigint
    /** Out of 65535. A bid made on the old 0-255 scale is exactly this value divided by 257. */
    borrowerRewardShare: bigint
    loanAmount: bigint
    accrueAmount: bigint
    stakeAmount: bigint
    /** borrowerFee snapshotted when the request was made, so a later change cannot reprice it. */
    requestFee: bigint
    /**
     * The borrower's cap on loan + accrue + collateral, 0n for none. Absent on a request packed before the
     * field existed, which the treasury reads as uncapped; leave it out here to build such a request.
     */
    maxStake?: bigint
    /**
     * The seat fee charged once if the loan is staked. Since the seat fee auction it is the borrower's bid
     * for `loanAmount` (docs/specs/2026-12-09-seat-fee-auction.md); before it, the flat fee snapshotted from
     * the config. A top-up leaves it as it is, a tail fill stores floor(F * L' / L), and a loan decided
     * before the share-only top-up stored it scaled to loan + accrue.
     * Absent on a request packed before the field existed, which the treasury reads as no fee; leave it
     * out here to build such a request. See docs/specs/2026-12-01-seat-fee.md.
     */
    seatFee?: bigint
    newStakeMsg: Cell
}

export interface LoanRequest {
    /** False when the round is unknown or the borrower has no request in it. Every other field is 0 then. */
    found: boolean
    /** The participation state the request is conceptually in. Meaningless unless `found`. */
    stage: ParticipationState
    /** The pool floor of the loan: m, or m' for a tail fill (see `Request.minPayment`). */
    minPayment: bigint
    /** Out of 65535. */
    borrowerRewardShare: bigint
    loanAmount: bigint
    accrueAmount: bigint
    stakeAmount: bigint
    /** The borrower fee snapshotted when the request was made. */
    requestFee: bigint
    /** The borrower's cap on loan + accrue + collateral, 0n for none. */
    maxStake: bigint
    /**
     * The seat fee of the request: the bid F, or F' for a tail fill (see `Request.seatFee`). 0n
     * for a request stored before the seat fee release.
     */
    seatFee: bigint
}

export interface Participation {
    state?: ParticipationState
    size?: bigint
    sorted?: Dictionary<bigint, Dictionary<bigint, unknown>>
    requests?: Dictionary<bigint, Request>
    /**
     * Internal to the loan decision, like `accepted` and `accrued`: the requests the decision turned
     * down, held only until `process_loan_requests` refunds them, seconds later. Kept as the raw
     * dictionary cell and deliberately NOT parsed; do not read it. `getLoanRequest` finds a borrower's
     * request in any stage.
     */
    rejected?: Cell | null
    /**
     * Internal to `decide_loan_requests`: the accepted loans, held only between the messages of one
     * decide chain and keyed however that loop needs (today by room per GRAM, then address). Kept as
     * the raw dictionary cell and deliberately NOT parsed, so its layout can change with the contract
     * without breaking any reader. Round-tripped untouched; do not read it.
     */
    accepted?: Cell | null
    /**
     * Internal to the loan decision, like `accepted`: the decided loans waiting for
     * `process_loan_requests` to send their stakes, held only between the messages of that chain. Kept
     * as the raw dictionary cell and deliberately NOT parsed; do not read it. A decided loan is in
     * `staked` once its stake is sent, and `getLoanRequest` finds a borrower's request in any stage.
     */
    accrued?: Cell | null
    staked?: Dictionary<bigint, Request>
    recovering?: Dictionary<bigint, Request>
    totalStaked?: bigint
    totalRecovered?: bigint
    currentVsetHash?: bigint
    stakeHeldFor?: bigint
    stakeHeldUntil?: bigint
    /**
     * What this round's loans that are decided but not yet recovered are counted as paying the pool: 0
     * while open, plus each loan's pending take k as it enters accrued (the deposit pricing's k, never
     * below its min_payment), minus it as the loan is recovered. Absent (undefined) on a record stored before the field existed. Written as 0 when left
     * out. `get_participation` does not return it; read it from the participations dict, and the pool's
     * sum from `getPendingTake`.
     */
    pendingTake?: bigint
    /**
     * The deposit pricing's tail (docs/specs/2026-12-12-deposit-price-from-recent-rewards.md), after
     * `pendingTake`: `rateP` (uint24), `weightW` and `gainG` (coins). Absent (undefined) on a record
     * stored before the tail existed, and left out of the cell unless one of the three is set, so a
     * live-layout record stays byte-exact; the contract reads an absent tail as 0, 0, 0.
     */
    rateP?: bigint
    weightW?: bigint
    gainG?: bigint
    /**
     * The reference yield's tail (docs/specs/2026-12-16-recovery-retry-and-governance-guards.md, Decision 8),
     * after the pricing tail: the best elector reward per GRAM of stake, in nanoGRAM, among the round's
     * elected loans whose answers have parked. Absent (undefined) on a record stored before the tail
     * existed, and left out of the cell unless set, so an older record stays byte-exact; the contract
     * reads an absent tail as 0. It is written only together with the pricing tail.
     */
    referenceYield?: bigint
}

/** What `getPendingTake` returns: what a deposit is priced with, and whether deposits are refused now. */
export interface PendingTake {
    /**
     * The pending take of every round that still owes its reward, net of the current governance fee. A
     * deposit of `c` coins (after fees) mints `c * totalTokens / (totalCoins + pendingTake)` tokens.
     */
    pendingTake: bigint
    /** True while a round is distributing; a deposit is refused (bounced) then, so wait. */
    deciding: boolean
}

export interface TreasuryConfig {
    totalCoins: bigint
    totalTokens: bigint
    totalStaking: bigint
    totalUnstaking: bigint
    totalBorrowersStake: bigint
    totalRequestFees: bigint
    /**
     * How much pool money defaulting borrowers walked away with, since the governor last cleared the
     * counter. Returned by `get_treasury_state` in its storage position.
     */
    deficit: bigint
    parent: Address | null
    participations: Dictionary<bigint, Participation>
    roundsImbalance: bigint
    stopped: boolean
    loanCodes: Dictionary<bigint, Cell>
    previousRate: bigint
    currentRate: bigint
    /**
     * How long `previousRate` took to grow into `currentRate`, in seconds: the span the published
     * window covers, measured between the `round_since` of two barrier releases. Not the length of a
     * round -- the window covers **two** releases, so in steady state this is about two rounds, and
     * it widens further across rounds where nothing was lent. It is the denominator an APY built on
     * `previousRate`/`currentRate` needs, and pairing it with the wrong one is the mistake it exists
     * to prevent. Renamed from `roundDuration` when the window widened, so the break is a compile
     * error rather than a silently halved APY.
     */
    windowDuration: bigint
    /** The highest round whose reward is in `currentRate`. Only ever moves forwards. */
    lastSettledRound: bigint
    halter: Address
    governor: Address
    proposedGovernor: Cell | null
    governanceFee: bigint
    borrowerFee: bigint
    /**
     * The borrower's contractual share of a loan's reward, out of 65535, set by the protocol rather
     * than bid. `request_loan` snapshots it into every request, so changing it cannot reprice a loan
     * already committed. Returned LAST by `get_treasury_state`; see
     * `docs/specs/2026-09-19-protocol-set-reward-share.md`.
     */
    rewardShare: bigint
    collectionCodes: Dictionary<bigint, Cell>
    billCodes: Dictionary<bigint, Cell>
    oldParents: Dictionary<bigint, unknown>
    /**
     * The middle observation of the three the window slides over: the rate at the previous release
     * and the round it happened on. Not published for its own sake -- it is the slot that lets
     * `previousRate` lag two releases instead of one, which is what cancels the round-to-round
     * oscillation that `roundsImbalance` produces. Stored next to the rate pair but returned LAST by
     * `get_treasury_state`, which is append-only so that no positional reader ever moves; see
     * `docs/specs/2026-09-07-two-round-rate-window.md`.
     */
    midRate: bigint
    midRound: bigint
    /**
     * The auction floors, governor-set and 0 for off. `minRequestStake` is, since the loan size limits
     * (docs/specs/2026-12-12-loan-size-limits.md), the minimum LOAN L_min in WHOLE GRAM: `request_loan_v2`
     * refuses a bid whose `loan_amount` is below it, and the stake ceiling T (loan + collateral) is derived
     * from it and config 17. `maxStakeLimit` (index 30) is the stored maximum stake, loan + top-up +
     * collateral, in WHOLE GRAM, 0 for none: the stake ceiling is also never above it. It is the stored
     * limit, not the computed ceiling. Its slot held the retired `stake_cap_floor`, which every
     * `set_auction_floors_v2` since the seat fee auction stored as 0 (an older state, like the live-state
     * fixture, still holds 2,500,000 there and reads as that maximum). See
     * docs/specs/2026-12-16-recovery-retry-and-governance-guards.md, Decision 12. Appended to
     * `get_treasury_state`; see `docs/specs/2026-09-28-auction-floors-and-forced-accrual.md`.
     */
    minEfficiency?: bigint
    minRequestStake?: bigint
    maxStakeLimit?: bigint
    /**
     * The flat fee per staked loan and the address it is sent to, both set by `set_seat_fee`. Appended to
     * `get_treasury_state` (indices 31-32); see docs/specs/2026-12-01-seat-fee.md. In a config, leave both
     * out to build a loan_config packed before the fields existed (it reads as no fee, recipient none).
     */
    seatFee?: bigint
    seatFeeRecipient?: Address | null
    /**
     * The seat fee auction (docs/specs/2026-12-09-seat-fee-auction.md). `minSeatRate` is the least seat fee
     * a normal bid may offer, and `poolFloorRate` what every loan owes the pool at least, both in nanoGRAM
     * per GRAM lent (50,000 is 50 GRAM per million). In storage they sit in the slots of the flat seat fee
     * and `minEfficiency`, which `get_treasury_state` now returns as 0 (indices 31 and 28); the rates are
     * appended at 33 and 34. In a config, each takes precedence over the old field of its slot when set and
     * not negative. Read from a treasury that predates them (33 values), both are -1. Since the measured
     * floor the stored `poolFloorRate` bits are no longer read (a config sets them only to test a rollback to
     * the bd1bec3c code), and index 34 returns the floor from the measured rates:
     * ceil(max(last, previous) x (65535 - reward share) / 65535).
     */
    minSeatRate?: bigint
    poolFloorRate?: bigint
    /**
     * The deposit pricing's settings (docs/specs/2026-12-12-*), appended to `get_treasury_state` at
     * indices 35-38. `lastMeasuredRate` and `previousMeasuredRate` are uint24 rates in nanoGRAM per GRAM
     * lent, `margin` is uint16 out of 65535 (1311, 2%, when absent from storage), `assumedFine` is uint32. In storage they
     * are optional blocks after the seat fee recipient: [lastMeasuredRate, previousMeasuredRate, margin] then
     * [assumedFine]. In a config they are written only when set and not negative, so a live-layout
     * fixture stays byte-exact (setting `assumedFine` writes the first block too). Read from a treasury
     * that predates them (35 values), all four are -1.
     */
    lastMeasuredRate?: bigint
    previousMeasuredRate?: bigint
    margin?: bigint
    assumedFine?: bigint
}

/** `get_treasury_state`'s tuple: the stored fields, and the instant-mint slot it keeps for positional readers. */
export interface TreasuryState extends TreasuryConfig {
    /** Always true: instant minting is the only mode. The slot stays so that no positional reader moves. */
    instantMint: boolean
}

export function treasuryConfigToCell(config: TreasuryConfig): Cell {
    const treasuryExtension = beginCell()
        .storeCoins(config.previousRate)
        .storeCoins(config.currentRate)
        .storeUint(config.windowDuration, 32)
        .storeUint(config.lastSettledRound, 32)
        .storeCoins(config.midRate)
        .storeUint(config.midRound, 32)
        .storeAddress(config.halter)
        .storeAddress(config.governor)
        .storeMaybeRef(config.proposedGovernor)
        .storeRef(beginCell().storeDictDirect(config.collectionCodes))
        .storeRef(beginCell().storeDictDirect(config.billCodes))
        .storeDict(config.oldParents)
    // The settings only the loan side reads, in the root's ref slot; see
    // docs/specs/2026-09-29-loan-config-cell.md.
    const loanConfig = beginCell()
        .storeUint(config.governanceFee, 16)
        .storeUint(config.borrowerFee, 16)
        .storeUint(config.rewardShare, 16)
        .storeUint(config.roundsImbalance, 8)
        // the pool floor rate since the seat fee auction, min_efficiency before it: the same 24 bits
        .storeUint(
            config.poolFloorRate !== undefined && config.poolFloorRate >= 0n
                ? config.poolFloorRate
                : (config.minEfficiency ?? 0n),
            24,
        )
        .storeUint(config.minRequestStake ?? 0n, 32)
        .storeUint(config.maxStakeLimit ?? 0n, 32)
    // the minimum seat rate since the seat fee auction, the flat seat fee before it: the same slot. -1 is
    // what getTreasuryState reads from a treasury that predates the seat fee: write that back in the old
    // layout, as it was, rather than throw on a negative coins value
    if (config.minSeatRate !== undefined && config.minSeatRate >= 0n) {
        loanConfig.storeCoins(config.minSeatRate).storeAddress(config.seatFeeRecipient ?? null)
    } else if (config.seatFee !== undefined && config.seatFee >= 0n) {
        loanConfig.storeCoins(config.seatFee).storeAddress(config.seatFeeRecipient ?? null)
    }
    // the deposit pricing blocks, only when set: -1 is what getTreasuryState reads from a treasury
    // that predates them
    const isSet = (v: bigint | undefined): v is bigint => v !== undefined && v >= 0n
    const assumedFine = isSet(config.assumedFine) ? config.assumedFine : undefined
    if (
        assumedFine !== undefined ||
        isSet(config.lastMeasuredRate) ||
        isSet(config.previousMeasuredRate) ||
        isSet(config.margin)
    ) {
        loanConfig
            .storeUint(isSet(config.lastMeasuredRate) ? config.lastMeasuredRate : 0n, 24)
            .storeUint(isSet(config.previousMeasuredRate) ? config.previousMeasuredRate : 0n, 24)
            .storeUint(isSet(config.margin) ? config.margin : 1311n, 16)
    }
    if (assumedFine !== undefined) {
        loanConfig.storeUint(assumedFine, 32)
    }
    loanConfig.storeRef(beginCell().storeDictDirect(config.loanCodes))
    return beginCell()
        .storeCoins(config.totalCoins)
        .storeCoins(config.totalTokens)
        .storeCoins(config.totalStaking)
        .storeCoins(config.totalUnstaking)
        .storeCoins(config.totalBorrowersStake)
        .storeCoins(config.totalRequestFees)
        .storeCoins(config.deficit)
        .storeAddress(config.parent)
        .storeDict(config.participations)
        .storeBit(config.stopped)
        .storeRef(loanConfig)
        .storeRef(treasuryExtension)
        .endCell()
}

export const emptyDictionaryValue: DictionaryValue<unknown> = {
    serialize: function () {
        return
    },
    parse: function (): unknown {
        return {}
    },
}

export const sortedDictionaryValue: DictionaryValue<Dictionary<bigint, unknown>> = {
    serialize: function (src: Dictionary<bigint, unknown>, builder: Builder) {
        builder.storeRef(beginCell().storeDictDirect(src))
    },
    parse: function (src: Slice): Dictionary<bigint, unknown> {
        return src.loadRef().beginParse().loadDictDirect(Dictionary.Keys.BigUint(256), emptyDictionaryValue)
    },
}

export const requestDictionaryValue: DictionaryValue<Request> = {
    serialize: function (src: Request, builder: Builder) {
        builder
            .storeCoins(src.minPayment)
            .storeUint(src.borrowerRewardShare, 16)
            .storeCoins(src.loanAmount)
            .storeCoins(src.accrueAmount)
            .storeCoins(src.stakeAmount)
            .storeUint(src.requestFee, 16)
        if (src.maxStake !== undefined || src.seatFee !== undefined) {
            builder.storeCoins(src.maxStake ?? 0n)
        }
        if (src.seatFee !== undefined) {
            builder.storeCoins(src.seatFee)
        }
        builder.storeRef(src.newStakeMsg)
    },
    parse: function (src: Slice): Request {
        const request: Request = {
            minPayment: src.loadCoins(),
            borrowerRewardShare: src.loadUintBig(16),
            loanAmount: src.loadCoins(),
            accrueAmount: src.loadCoins(),
            stakeAmount: src.loadCoins(),
            requestFee: src.loadUintBig(16),
            newStakeMsg: Cell.EMPTY,
        }
        if (src.remainingBits > 0) {
            request.maxStake = src.loadCoins()
        }
        if (src.remainingBits > 0) {
            request.seatFee = src.loadCoins()
        }
        request.newStakeMsg = src.loadRef()
        return request
    },
}

/**
 * A parked recover_stake_result: what the loan sent and what the elector paid out of its credit (0 for a loan
 * of the older code). While a round is recovering, its `accrued` dictionary holds these, by borrower address,
 * until the batch settlement books them.
 */
export interface ParkedAnswer {
    incoming: bigint
    electorValue: bigint
}

export const parkedAnswerDictionaryValue: DictionaryValue<ParkedAnswer> = {
    serialize: function (src: ParkedAnswer, builder: Builder) {
        builder.storeCoins(src.incoming).storeCoins(src.electorValue)
    },
    parse: function (src: Slice): ParkedAnswer {
        const parked = { incoming: src.loadCoins(), electorValue: src.loadCoins() }
        src.endParse()
        return parked
    },
}

/** The parked answers of a recovering round, from its raw `accrued` cell. */
export function parkedAnswers(accrued: Cell | null | undefined): Dictionary<bigint, ParkedAnswer> {
    return Dictionary.loadDirect(Dictionary.Keys.BigUint(256), parkedAnswerDictionaryValue, accrued ?? null)
}

export const participationDictionaryValue: DictionaryValue<Participation> = {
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
            .storeCoins(src.pendingTake ?? 0)
        if (src.rateP !== undefined || src.weightW !== undefined || src.gainG !== undefined) {
            builder
                .storeUint(src.rateP ?? 0, 24)
                .storeCoins(src.weightW ?? 0)
                .storeCoins(src.gainG ?? 0)
            if (src.referenceYield !== undefined) {
                builder.storeUint(src.referenceYield, 64)
            }
        }
    },
    parse: function (src: Slice): Participation {
        const participation: Participation = {
            // eslint-disable-next-line @typescript-eslint/no-unsafe-enum-assignment -- the chain stores the state as a uint
            state: src.loadUint(4),
            size: src.loadUintBig(16),
            sorted: src.loadDict(Dictionary.Keys.BigUint(120), sortedDictionaryValue),
            requests: src.loadDict(Dictionary.Keys.BigUint(256), requestDictionaryValue),
            rejected: src.loadMaybeRef(),
            accepted: src.loadMaybeRef(),
            accrued: src.loadMaybeRef(),
            staked: src.loadDict(Dictionary.Keys.BigUint(256), requestDictionaryValue),
            recovering: src.loadDict(Dictionary.Keys.BigUint(256), requestDictionaryValue),
            totalStaked: src.loadCoins(),
            totalRecovered: src.loadCoins(),
            currentVsetHash: src.loadUintBig(256),
            stakeHeldFor: src.loadUintBig(32),
            stakeHeldUntil: src.loadUintBig(32),
        }
        participation.pendingTake = src.loadCoins()
        if (src.remainingBits > 0) {
            participation.rateP = src.loadUintBig(24)
            participation.weightW = src.loadCoins()
            participation.gainG = src.loadCoins()
            if (src.remainingBits > 0) {
                participation.referenceYield = src.loadUintBig(64)
            }
        }
        return participation
    },
}

export class Treasury implements Contract {
    constructor(
        readonly address: Address,
        readonly init?: { code: Cell; data: Cell },
    ) {}

    static createFromAddress(address: Address) {
        return new Treasury(address)
    }

    static createFromConfig(config: TreasuryConfig, code: Cell, workchain = 0) {
        const data = treasuryConfigToCell(config)
        const init = { code, data }
        return new Treasury(contractAddress(workchain, init), init)
    }

    async sendMessage(
        provider: ContractProvider,
        via: Sender,
        opts: {
            value: bigint | string
            bounce?: boolean
            sendMode?: SendMode
            body?: Cell | string
        },
    ) {
        await provider.internal(via, opts)
    }

    async sendDeploy(
        provider: ContractProvider,
        via: Sender,
        opts: {
            value: bigint | string
            bounce?: boolean
            sendMode?: SendMode
            queryId?: bigint
        },
    ) {
        await this.sendTopUp(provider, via, opts)
    }

    async sendTopUp(
        provider: ContractProvider,
        via: Sender,
        opts: {
            value: bigint | string
            bounce?: boolean
            sendMode?: SendMode
            queryId?: bigint
        },
    ) {
        await this.sendMessage(provider, via, {
            value: opts.value,
            bounce: opts.bounce,
            sendMode: opts.sendMode,
            body: beginCell()
                .storeUint(op.topUp, 32)
                .storeUint(opts.queryId ?? 0, 64)
                .endCell(),
        })
    }

    async sendDepositCoins(
        provider: ContractProvider,
        via: Sender,
        opts: {
            value: bigint | string
            bounce?: boolean
            sendMode?: SendMode
            queryId?: bigint
            owner?: Address
            coins?: bigint
            ownershipAssignedAmount?: bigint
            referrer?: Address
        },
    ) {
        await this.sendMessage(provider, via, {
            value: opts.value,
            bounce: opts.bounce,
            sendMode: opts.sendMode,
            body: beginCell()
                .storeUint(op.depositCoins, 32)
                .storeUint(opts.queryId ?? 0, 64)
                .storeAddress(opts.owner)
                .storeCoins(opts.coins ?? 0)
                .storeCoins(opts.ownershipAssignedAmount ?? 0)
                .storeAddress(opts.referrer)
                .endCell(),
        })
    }

    async sendProvideCurrentQuote(
        provider: ContractProvider,
        via: Sender,
        opts: {
            value: bigint | string
            bounce?: boolean
            sendMode?: SendMode
            queryId?: bigint
            customPayload?: Cell
        },
    ) {
        await this.sendMessage(provider, via, {
            value: opts.value,
            bounce: opts.bounce,
            sendMode: opts.sendMode,
            body: beginCell()
                .storeUint(op.provideCurrentQuote, 32)
                .storeUint(opts.queryId ?? 0, 64)
                .storeMaybeRef(opts.customPayload)
                .endCell(),
        })
    }

    /**
     * The retired `request_loan` (a min_payment bid), for a treasury before the seat fee auction. The
     * current code refuses it with invalid_op and bounces the collateral; use `sendRequestLoanV2`.
     */
    async sendRequestLoan(
        provider: ContractProvider,
        via: Sender,
        opts: {
            value: bigint | string
            bounce?: boolean
            sendMode?: SendMode
            queryId?: bigint
            roundSince: bigint
            loanAmount: bigint | string
            minPayment: bigint | string
            /**
             * The most this loan will stake in total -- loan + accrue + collateral, own stake included --
             * or 0 for no cap. Required, as it is on the wire.
             */
            maxStake: bigint | string
            /**
             * The seat fee this request agrees to (docs/specs/2026-12-02-explicit-seat-fee.md): it must
             * equal what the treasury will store -- get_treasury_state index 31 for a new bid or a
             * revision before the close -- or the bid is refused with exit 112. Left out, the body states 0, which is also what
             * the code before the seat fee release accepts; send it only when the expected fee is not 0.
             */
            seatFee?: bigint | string
            newStakeMsg: Cell
        },
    ) {
        const body = beginCell()
            .storeUint(op.requestLoan, 32)
            .storeUint(opts.queryId ?? 0, 64)
            .storeUint(opts.roundSince, 32)
            .storeCoins(tonValue(opts.loanAmount))
            .storeCoins(tonValue(opts.minPayment))
            .storeCoins(tonValue(opts.maxStake))
        if (opts.seatFee !== undefined) {
            body.storeCoins(tonValue(opts.seatFee))
        }
        body.storeRef(opts.newStakeMsg)
        await this.sendMessage(provider, via, {
            value: opts.value,
            bounce: opts.bounce,
            sendMode: opts.sendMode,
            body: body.endCell(),
        })
    }

    /**
     * A bid in the seat fee auction (docs/specs/2026-12-09-seat-fee-auction.md): `seatFee` is the GRAM
     * offered to Hipo for `loanAmount`, and bids rank by `seatFee / loanAmount`. It must be at least the
     * minimum seat rate (`getTreasuryState().minSeatRate`, nanoGRAM per GRAM) times the loan, or the bid is
     * refused with exit 114, and below 1/256 per GRAM. Collateral (`value` less the request fee) must cover
     * the pool floor (index 34 times the loan, rounded up), the burn floor, the seat fee and the max
     * punishment of loan + collateral. The loan must be at least the minimum loan and loan + collateral at most
     * the stake ceiling T, and the signed max_factor at least config 17's (docs/specs/2026-12-12-loan-size-limits.md).
     * The top-up is share-only: it adds no floor or seat fee and needs no extra collateral.
     */
    async sendRequestLoanV2(
        provider: ContractProvider,
        via: Sender,
        opts: {
            value: bigint | string
            bounce?: boolean
            sendMode?: SendMode
            queryId?: bigint
            roundSince: bigint
            loanAmount: bigint | string
            seatFee: bigint | string
            /**
             * The most this loan will stake in total -- loan + accrue + collateral, own stake included --
             * or 0 for no cap. Required, as it is on the wire.
             */
            maxStake: bigint | string
            newStakeMsg: Cell
        },
    ) {
        await this.sendMessage(provider, via, {
            value: opts.value,
            bounce: opts.bounce,
            sendMode: opts.sendMode,
            body: beginCell()
                .storeUint(op.requestLoanV2, 32)
                .storeUint(opts.queryId ?? 0, 64)
                .storeUint(opts.roundSince, 32)
                .storeCoins(tonValue(opts.loanAmount))
                .storeCoins(tonValue(opts.seatFee))
                .storeCoins(tonValue(opts.maxStake))
                .storeRef(opts.newStakeMsg)
                .endCell(),
        })
    }

    async sendParticipateInElection(
        provider: ContractProvider,
        opts: {
            queryId?: bigint
            roundSince: bigint
        },
    ) {
        const message = beginCell()
            .storeUint(op.participateInElection, 32)
            .storeUint(opts.queryId ?? 0, 64)
            .storeUint(opts.roundSince, 32)
            .endCell()
        await provider.external(message)
    }

    async sendVsetChanged(
        provider: ContractProvider,
        opts: {
            queryId?: bigint
            roundSince: bigint
        },
    ) {
        const message = beginCell()
            .storeUint(op.vsetChanged, 32)
            .storeUint(opts.queryId ?? 0, 64)
            .storeUint(opts.roundSince, 32)
            .endCell()
        await provider.external(message)
    }

    async sendFinishParticipation(
        provider: ContractProvider,
        opts: {
            queryId?: bigint
            roundSince: bigint
        },
    ) {
        const message = beginCell()
            .storeUint(op.finishParticipation, 32)
            .storeUint(opts.queryId ?? 0, 64)
            .storeUint(opts.roundSince, 32)
            .endCell()
        await provider.external(message)
    }

    async sendProposeGovernor(
        provider: ContractProvider,
        via: Sender,
        opts: {
            value: bigint | string
            bounce?: boolean
            sendMode?: SendMode
            queryId?: bigint
            newGovernor: Address
        },
    ) {
        await this.sendMessage(provider, via, {
            value: opts.value,
            bounce: opts.bounce,
            sendMode: opts.sendMode,
            body: beginCell()
                .storeUint(op.proposeGovernor, 32)
                .storeUint(opts.queryId ?? 0, 64)
                .storeAddress(opts.newGovernor)
                .endCell(),
        })
    }

    async sendAcceptGovernance(
        provider: ContractProvider,
        via: Sender,
        opts: {
            value: bigint | string
            bounce?: boolean
            sendMode?: SendMode
            queryId?: bigint
        },
    ) {
        await this.sendMessage(provider, via, {
            value: opts.value,
            bounce: opts.bounce,
            sendMode: opts.sendMode,
            body: beginCell()
                .storeUint(op.acceptGovernance, 32)
                .storeUint(opts.queryId ?? 0, 64)
                .endCell(),
        })
    }

    async sendSetHalter(
        provider: ContractProvider,
        via: Sender,
        opts: {
            value: bigint | string
            bounce?: boolean
            sendMode?: SendMode
            queryId?: bigint
            newHalter: Address
        },
    ) {
        await this.sendMessage(provider, via, {
            value: opts.value,
            bounce: opts.bounce,
            sendMode: opts.sendMode,
            body: beginCell()
                .storeUint(op.setHalter, 32)
                .storeUint(opts.queryId ?? 0, 64)
                .storeAddress(opts.newHalter)
                .endCell(),
        })
    }

    async sendSetStopped(
        provider: ContractProvider,
        via: Sender,
        opts: {
            value: bigint | string
            bounce?: boolean
            sendMode?: SendMode
            queryId?: bigint
            newStopped: boolean
        },
    ) {
        await this.sendMessage(provider, via, {
            value: opts.value,
            bounce: opts.bounce,
            sendMode: opts.sendMode,
            body: beginCell()
                .storeUint(op.setStopped, 32)
                .storeUint(opts.queryId ?? 0, 64)
                .storeBit(opts.newStopped)
                .endCell(),
        })
    }

    async sendSetBorrowerFee(
        provider: ContractProvider,
        via: Sender,
        opts: {
            value: bigint | string
            bounce?: boolean
            sendMode?: SendMode
            queryId?: bigint
            /** Out of 65535 of each borrower's contractual share of a round's reward. 0 disables. */
            newBorrowerFee: bigint
        },
    ) {
        await this.sendMessage(provider, via, {
            value: opts.value,
            bounce: opts.bounce,
            sendMode: opts.sendMode,
            body: beginCell()
                .storeUint(op.setBorrowerFee, 32)
                .storeUint(opts.queryId ?? 0, 64)
                .storeUint(opts.newBorrowerFee, 16)
                .endCell(),
        })
    }

    async sendSetAssumedFine(
        provider: ContractProvider,
        via: Sender,
        opts: {
            value: bigint | string
            bounce?: boolean
            sendMode?: SendMode
            queryId?: bigint
            finePart: bigint
        },
    ) {
        await this.sendMessage(provider, via, {
            value: opts.value,
            bounce: opts.bounce,
            sendMode: opts.sendMode,
            body: beginCell()
                .storeUint(op.setAssumedFine, 32)
                .storeUint(opts.queryId ?? 0, 64)
                .storeUint(opts.finePart, 32)
                .endCell(),
        })
    }

    /**
     * The minimum loan and the maximum stake (loan + top-up + collateral), both in WHOLE GRAM, the maximum 0
     * for none; governor only, the stored bits of the old pool floor rate kept. Refused with exit 109 for a
     * minimum of 0, a non-zero maximum below 1.1 times the minimum, or a stake ceiling under config 17's
     * `min_stake` plus 1 GRAM; with exit 113 for a change of either limit from the close until the next round
     * starts; with exit 103 for anyone else, the halter included. Replaces set_min_loan and
     * set_auction_floors_v2. See docs/specs/2026-12-16-recovery-retry-and-governance-guards.md, Decision 12.
     */
    async sendSetLoanLimits(
        provider: ContractProvider,
        via: Sender,
        opts: {
            value: bigint | string
            bounce?: boolean
            sendMode?: SendMode
            queryId?: bigint
            minLoan: bigint
            maxStakeLimit: bigint
        },
    ) {
        await this.sendMessage(provider, via, {
            value: opts.value,
            bounce: opts.bounce,
            sendMode: opts.sendMode,
            body: beginCell()
                .storeUint(op.setLoanLimits, 32)
                .storeUint(opts.queryId ?? 0, 64)
                .storeUint(opts.minLoan, 32)
                .storeUint(opts.maxStakeLimit, 32)
                .endCell(),
        })
    }

    /**
     * The deposit pricing's margin (out of 65535, at most 6554), its two rates (uint24, nanoGRAM per GRAM of
     * weighted lent amount), or both. A part left out (undefined) keeps its stored value; the rates go
     * together. See docs/specs/2026-12-12-deposit-price-from-recent-rewards.md, Decision 5.
     */
    async sendSetDepositPricing(
        provider: ContractProvider,
        via: Sender,
        opts: {
            value: bigint | string
            bounce?: boolean
            sendMode?: SendMode
            queryId?: bigint
            margin?: bigint
            rates?: { lastMeasuredRate: bigint; previousMeasuredRate: bigint }
        },
    ) {
        const body = beginCell()
            .storeUint(op.setDepositPricing, 32)
            .storeUint(opts.queryId ?? 0, 64)
        if (opts.margin !== undefined) {
            body.storeBit(1).storeUint(opts.margin, 16)
        } else {
            body.storeBit(0)
        }
        if (opts.rates !== undefined) {
            body.storeBit(1).storeUint(opts.rates.lastMeasuredRate, 24).storeUint(opts.rates.previousMeasuredRate, 24)
        } else {
            body.storeBit(0)
        }
        await this.sendMessage(provider, via, {
            value: opts.value,
            bounce: opts.bounce,
            sendMode: opts.sendMode,
            body: body.endCell(),
        })
    }

    async sendSetRewardShare(
        provider: ContractProvider,
        via: Sender,
        opts: {
            value: bigint | string
            bounce?: boolean
            sendMode?: SendMode
            queryId?: bigint
            newRewardShare: bigint
        },
    ) {
        await this.sendMessage(provider, via, {
            value: opts.value,
            bounce: opts.bounce,
            sendMode: opts.sendMode,
            body: beginCell()
                .storeUint(op.setRewardShare, 32)
                .storeUint(opts.queryId ?? 0, 64)
                .storeUint(opts.newRewardShare, 16)
                .endCell(),
        })
    }

    /**
     * The retired `set_auction_floors`, for a treasury before the seat fee auction (refused with invalid_op
     * since, as `set_auction_floors_v2` is; use `sendSetLoanLimits`). Sets the three auction floors at once.
     * `minRequestStake` and `stakeCapFloor` are in WHOLE GRAM;
     * a non-zero `stakeCapFloor` below `minRequestStake` was refused. 0 turns a floor off.
     */
    async sendSetAuctionFloors(
        provider: ContractProvider,
        via: Sender,
        opts: {
            value: bigint | string
            bounce?: boolean
            sendMode?: SendMode
            queryId?: bigint
            minEfficiency: bigint
            minRequestStake: bigint
            stakeCapFloor: bigint
        },
    ) {
        await this.sendMessage(provider, via, {
            value: opts.value,
            bounce: opts.bounce,
            sendMode: opts.sendMode,
            body: beginCell()
                .storeUint(op.setAuctionFloors, 32)
                .storeUint(opts.queryId ?? 0, 64)
                .storeUint(opts.minEfficiency, 24)
                .storeUint(opts.minRequestStake, 32)
                .storeUint(opts.stakeCapFloor, 32)
                .endCell(),
        })
    }

    /**
     * The retired `set_seat_fee`, for a treasury before the seat fee auction (refused with invalid_op since;
     * use `sendSetSeatRate`). Sets the flat fee per staked loan (nanoGRAM, at most 1,000 GRAM) and the basechain address it is
     * sent to, together. Requests snapshot the fee when made, so this never reprices a committed loan.
     */
    async sendSetSeatFee(
        provider: ContractProvider,
        via: Sender,
        opts: {
            value: bigint | string
            bounce?: boolean
            sendMode?: SendMode
            queryId?: bigint
            seatFee: bigint
            recipient: Address
        },
    ) {
        await this.sendMessage(provider, via, {
            value: opts.value,
            bounce: opts.bounce,
            sendMode: opts.sendMode,
            body: beginCell()
                .storeUint(op.setSeatFee, 32)
                .storeUint(opts.queryId ?? 0, 64)
                .storeCoins(opts.seatFee)
                .storeAddress(opts.recipient)
                .endCell(),
        })
    }

    /**
     * The retired `set_auction_floors_v2`: the pool floor rate with the two loan limits. Refused with
     * invalid_op since the measured floor (use `sendSetLoanLimits`); kept to prove the refusal and to drive
     * a treasury of the bd1bec3c code.
     */
    async sendSetAuctionFloorsV2(
        provider: ContractProvider,
        via: Sender,
        opts: {
            value: bigint | string
            bounce?: boolean
            sendMode?: SendMode
            queryId?: bigint
            poolFloorRate: bigint
            minRequestStake: bigint
            maxStakeLimit: bigint
        },
    ) {
        await this.sendMessage(provider, via, {
            value: opts.value,
            bounce: opts.bounce,
            sendMode: opts.sendMode,
            body: beginCell()
                .storeUint(op.setAuctionFloorsV2, 32)
                .storeUint(opts.queryId ?? 0, 64)
                .storeUint(opts.poolFloorRate, 24)
                .storeUint(opts.minRequestStake, 32)
                .storeUint(opts.maxStakeLimit, 32)
                .endCell(),
        })
    }

    /**
     * Sets the minimum seat rate (nanoGRAM per GRAM lent, at most 1,000,000) and the basechain address every
     * seat fee is sent to, together. The rate changes only in the fee-change window (exit 113 outside); the
     * recipient alone may change at any time.
     */
    async sendSetSeatRate(
        provider: ContractProvider,
        via: Sender,
        opts: {
            value: bigint | string
            bounce?: boolean
            sendMode?: SendMode
            queryId?: bigint
            minSeatRate: bigint
            recipient: Address
        },
    ) {
        await this.sendMessage(provider, via, {
            value: opts.value,
            bounce: opts.bounce,
            sendMode: opts.sendMode,
            body: beginCell()
                .storeUint(op.setSeatRate, 32)
                .storeUint(opts.queryId ?? 0, 64)
                .storeUint(opts.minSeatRate, 32)
                .storeAddress(opts.recipient)
                .endCell(),
        })
    }

    async sendSetGovernanceFee(
        provider: ContractProvider,
        via: Sender,
        opts: {
            value: bigint | string
            bounce?: boolean
            sendMode?: SendMode
            queryId?: bigint
            newGovernanceFee: bigint
        },
    ) {
        await this.sendMessage(provider, via, {
            value: opts.value,
            bounce: opts.bounce,
            sendMode: opts.sendMode,
            body: beginCell()
                .storeUint(op.setGovernanceFee, 32)
                .storeUint(opts.queryId ?? 0, 64)
                .storeUint(opts.newGovernanceFee, 16)
                .endCell(),
        })
    }

    async sendSetDeficit(
        provider: ContractProvider,
        via: Sender,
        opts: {
            value: bigint | string
            bounce?: boolean
            sendMode?: SendMode
            queryId?: bigint
            newDeficit: bigint
        },
    ) {
        await this.sendMessage(provider, via, {
            value: opts.value,
            bounce: opts.bounce,
            sendMode: opts.sendMode,
            body: beginCell()
                .storeUint(op.setDeficit, 32)
                .storeUint(opts.queryId ?? 0, 64)
                .storeCoins(opts.newDeficit)
                .endCell(),
        })
    }

    async sendSetRoundsImbalance(
        provider: ContractProvider,
        via: Sender,
        opts: {
            value: bigint | string
            bounce?: boolean
            sendMode?: SendMode
            queryId?: bigint
            newRoundsImbalance: bigint
        },
    ) {
        await this.sendMessage(provider, via, {
            value: opts.value,
            bounce: opts.bounce,
            sendMode: opts.sendMode,
            body: beginCell()
                .storeUint(op.setRoundsImbalance, 32)
                .storeUint(opts.queryId ?? 0, 64)
                .storeUint(opts.newRoundsImbalance, 8)
                .endCell(),
        })
    }

    async sendSendMessageToLoan(
        provider: ContractProvider,
        via: Sender,
        opts: {
            value: bigint | string
            bounce?: boolean
            sendMode?: SendMode
            queryId?: bigint
            borrower: Address
            roundSince: bigint
            message: Cell
        },
    ) {
        await this.sendMessage(provider, via, {
            value: opts.value,
            bounce: opts.bounce,
            sendMode: opts.sendMode,
            body: beginCell()
                .storeUint(op.sendMessageToLoan, 32)
                .storeUint(opts.queryId ?? 0, 64)
                .storeAddress(opts.borrower)
                .storeUint(opts.roundSince, 32)
                .storeRef(opts.message)
                .endCell(),
        })
    }

    async sendRetryRecoverStakes(
        provider: ContractProvider,
        via: Sender,
        opts: {
            value: bigint | string
            bounce?: boolean
            sendMode?: SendMode
            queryId?: bigint
            roundSince: bigint
        },
    ) {
        await this.sendMessage(provider, via, {
            value: opts.value,
            bounce: opts.bounce,
            sendMode: opts.sendMode,
            body: beginCell()
                .storeUint(op.retryRecoverStakes, 32)
                .storeUint(opts.queryId ?? 0, 64)
                .storeUint(opts.roundSince, 32)
                .endCell(),
        })
    }

    // Governor only: gives up waiting for a round's lost stakes and asks every loan still in `staked` once more.
    /**
     * Halter or governor: starts a round's batch settlement of parked answers again, from the lowest address. The round
     * must be recovering with no answer outstanding (staked empty, size 0) and some answer parked.
     */
    async sendRetrySettleParked(
        provider: ContractProvider,
        via: Sender,
        opts: {
            value: bigint | string
            bounce?: boolean
            sendMode?: SendMode
            queryId?: bigint
            roundSince: bigint
        },
    ) {
        await this.sendMessage(provider, via, {
            value: opts.value,
            bounce: opts.bounce,
            sendMode: opts.sendMode,
            body: beginCell()
                .storeUint(op.retrySettleParked, 32)
                .storeUint(opts.queryId ?? 0, 64)
                .storeUint(opts.roundSince, 32)
                .endCell(),
        })
    }

    async sendSettleLostLoans(
        provider: ContractProvider,
        via: Sender,
        opts: {
            value: bigint | string
            bounce?: boolean
            sendMode?: SendMode
            queryId?: bigint
            roundSince: bigint
        },
    ) {
        await this.sendMessage(provider, via, {
            value: opts.value,
            bounce: opts.bounce,
            sendMode: opts.sendMode,
            body: beginCell()
                .storeUint(op.settleLostLoans, 32)
                .storeUint(opts.queryId ?? 0, 64)
                .storeUint(opts.roundSince, 32)
                .endCell(),
        })
    }

    async sendRetryMintBill(
        provider: ContractProvider,
        via: Sender,
        opts: {
            value: bigint | string
            bounce?: boolean
            sendMode?: SendMode
            queryId?: bigint
            roundSince: bigint
            amount: bigint
            unstake: boolean
            owner: Address
            parent: Address
            ownershipAssignedAmount: bigint
        },
    ) {
        await this.sendMessage(provider, via, {
            value: opts.value,
            bounce: opts.bounce,
            sendMode: opts.sendMode,
            body: beginCell()
                .storeUint(op.retryMintBill, 32)
                .storeUint(opts.queryId ?? 0, 64)
                .storeUint(opts.roundSince, 32)
                .storeCoins(opts.amount)
                .storeBit(opts.unstake)
                .storeAddress(opts.owner)
                .storeAddress(opts.parent)
                .storeCoins(opts.ownershipAssignedAmount)
                .endCell(),
        })
    }

    async sendRetryBurnAll(
        provider: ContractProvider,
        via: Sender,
        opts: {
            value: bigint | string
            bounce?: boolean
            sendMode?: SendMode
            queryId?: bigint
            roundSince: bigint
            startIndex?: bigint
        },
    ) {
        await this.sendMessage(provider, via, {
            value: opts.value,
            bounce: opts.bounce,
            sendMode: opts.sendMode,
            body: beginCell()
                .storeUint(op.retryBurnAll, 32)
                .storeUint(opts.queryId ?? 0, 64)
                .storeUint(opts.roundSince, 32)
                .storeUint(opts.startIndex ?? 0, 64)
                .endCell(),
        })
    }

    async sendRetryBurnReady(
        provider: ContractProvider,
        via: Sender,
        opts: {
            value: bigint | string
            bounce?: boolean
            sendMode?: SendMode
            queryId?: bigint
        },
    ) {
        await this.sendMessage(provider, via, {
            value: opts.value,
            bounce: opts.bounce,
            sendMode: opts.sendMode,
            body: beginCell()
                .storeUint(op.retryBurnReady, 32)
                .storeUint(opts.queryId ?? 0, 64)
                .endCell(),
        })
    }

    async sendSetParent(
        provider: ContractProvider,
        via: Sender,
        opts: {
            value: bigint | string
            bounce?: boolean
            sendMode?: SendMode
            queryId?: bigint
            newParent: Address
        },
    ) {
        await this.sendMessage(provider, via, {
            value: opts.value,
            bounce: opts.bounce,
            sendMode: opts.sendMode,
            body: beginCell()
                .storeUint(op.setParent, 32)
                .storeUint(opts.queryId ?? 0, 64)
                .storeAddress(opts.newParent)
                .endCell(),
        })
    }

    async sendProxySetContent(
        provider: ContractProvider,
        via: Sender,
        opts: {
            value: bigint | string
            bounce?: boolean
            sendMode?: SendMode
            queryId?: bigint
            destination: Address
            newContent: Cell
        },
    ) {
        await this.sendMessage(provider, via, {
            value: opts.value,
            bounce: opts.bounce,
            sendMode: opts.sendMode,
            body: beginCell()
                .storeUint(op.proxySetContent, 32)
                .storeUint(opts.queryId ?? 0, 64)
                .storeAddress(opts.destination)
                .storeRef(opts.newContent)
                .endCell(),
        })
    }

    async sendWithdrawSurplus(
        provider: ContractProvider,
        via: Sender,
        opts: {
            value: bigint | string
            bounce?: boolean
            sendMode?: SendMode
            queryId?: bigint
            destination: Address
        },
    ) {
        await this.sendMessage(provider, via, {
            value: opts.value,
            bounce: opts.bounce,
            sendMode: opts.sendMode,
            body: beginCell()
                .storeUint(op.withdrawSurplus, 32)
                .storeUint(opts.queryId ?? 0, 64)
                .storeAddress(opts.destination)
                .endCell(),
        })
    }

    async sendProxyWithdrawSurplus(
        provider: ContractProvider,
        via: Sender,
        opts: {
            value: bigint | string
            bounce?: boolean
            sendMode?: SendMode
            queryId?: bigint
            destination: Address
        },
    ) {
        await this.sendMessage(provider, via, {
            value: opts.value,
            bounce: opts.bounce,
            sendMode: opts.sendMode,
            body: beginCell()
                .storeUint(op.proxyWithdrawSurplus, 32)
                .storeUint(opts.queryId ?? 0, 64)
                .storeAddress(opts.destination)
                .endCell(),
        })
    }

    async sendUpgradeCode(
        provider: ContractProvider,
        via: Sender,
        opts: {
            value: bigint | string
            bounce?: boolean
            sendMode?: SendMode
            queryId?: bigint
            newCode: Cell
            migrateCode?: Cell
            returnExcess?: Address | null
        },
    ) {
        await this.sendMessage(provider, via, {
            value: opts.value,
            bounce: opts.bounce,
            sendMode: opts.sendMode,
            body: beginCell()
                .storeUint(op.upgradeCode, 32)
                .storeUint(opts.queryId ?? 0, 64)
                .storeRef(opts.newCode)
                .storeMaybeRef(opts.migrateCode)
                .storeAddress(opts.returnExcess === undefined ? via.address : opts.returnExcess)
                .endCell(),
        })
    }

    async sendProxyUpgradeCode(
        provider: ContractProvider,
        via: Sender,
        opts: {
            value: bigint | string
            bounce?: boolean
            sendMode?: SendMode
            queryId?: bigint
            destination: Address
            newCode: Cell
            migrateCode?: Cell
        },
    ) {
        await this.sendMessage(provider, via, {
            value: opts.value,
            bounce: opts.bounce,
            sendMode: opts.sendMode,
            body: beginCell()
                .storeUint(op.proxyUpgradeCode, 32)
                .storeUint(opts.queryId ?? 0, 64)
                .storeAddress(opts.destination)
                .storeRef(opts.newCode)
                .storeMaybeRef(opts.migrateCode)
                .endCell(),
        })
    }

    async sendSendUpgradeWallet(
        provider: ContractProvider,
        via: Sender,
        opts: {
            value: bigint | string
            bounce?: boolean
            sendMode?: SendMode
            queryId?: bigint
            destination: Address
            owner: Address
        },
    ) {
        await this.sendMessage(provider, via, {
            value: opts.value,
            bounce: opts.bounce,
            sendMode: opts.sendMode,
            body: beginCell()
                .storeUint(op.sendUpgradeWallet, 32)
                .storeUint(opts.queryId ?? 0, 64)
                .storeAddress(opts.destination)
                .storeAddress(opts.owner)
                .endCell(),
        })
    }

    async sendProxyAddLibrary(
        provider: ContractProvider,
        via: Sender,
        opts: {
            value: bigint | string
            bounce?: boolean
            sendMode?: SendMode
            queryId?: bigint
            destination: Address
            code: Cell
        },
    ) {
        await this.sendMessage(provider, via, {
            value: opts.value,
            bounce: opts.bounce,
            sendMode: opts.sendMode,
            body: beginCell()
                .storeUint(op.proxyAddLibrary, 32)
                .storeUint(opts.queryId ?? 0, 64)
                .storeAddress(opts.destination)
                .storeRef(opts.code)
                .endCell(),
        })
    }

    async sendProxyRemoveLibrary(
        provider: ContractProvider,
        via: Sender,
        opts: {
            value: bigint | string
            bounce?: boolean
            sendMode?: SendMode
            queryId?: bigint
            destination: Address
            codeHash: bigint
        },
    ) {
        await this.sendMessage(provider, via, {
            value: opts.value,
            bounce: opts.bounce,
            sendMode: opts.sendMode,
            body: beginCell()
                .storeUint(op.proxyRemoveLibrary, 32)
                .storeUint(opts.queryId ?? 0, 64)
                .storeAddress(opts.destination)
                .storeUint(opts.codeHash, 256)
                .endCell(),
        })
    }

    async sendGiftCoins(
        provider: ContractProvider,
        via: Sender,
        opts: {
            value: bigint | string
            bounce?: boolean
            sendMode?: SendMode
            queryId?: bigint
            coins: bigint
        },
    ) {
        await this.sendMessage(provider, via, {
            value: opts.value,
            bounce: opts.bounce,
            sendMode: opts.sendMode,
            body: beginCell()
                .storeUint(op.giftCoins, 32)
                .storeUint(opts.queryId ?? 0, 64)
                .storeCoins(opts.coins)
                .endCell(),
        })
    }

    async getTimes(provider: ContractProvider): Promise<Times> {
        const { stack } = await provider.get('get_times', [])
        return {
            currentRoundSince: stack.readBigNumber(),
            participateSince: stack.readBigNumber(),
            participateUntil: stack.readBigNumber(),
            nextRoundSince: stack.readBigNumber(),
            nextRoundUntil: stack.readBigNumber(),
            stakeHeldFor: stack.readBigNumber(),
        }
    }

    /**
     * The tuple is append-only and covers every field the treasury stores; it does not mirror storage
     * order.
     */
    async getTreasuryState(provider: ContractProvider): Promise<TreasuryState> {
        const { stack } = await provider.get('get_treasury_state', [])

        const totalCoins = stack.readBigNumber()
        const totalTokens = stack.readBigNumber()
        const totalStaking = stack.readBigNumber()
        const totalUnstaking = stack.readBigNumber()
        const totalBorrowersStake = stack.readBigNumber()
        const deficit = stack.readBigNumber()
        const parent = stack.readAddressOpt()
        const participations = Dictionary.loadDirect(
            Dictionary.Keys.BigUint(32),
            participationDictionaryValue,
            stack.readCellOpt(),
        )
        const roundsImbalance = stack.readBigNumber()
        const stopped = stack.readBoolean()
        const instantMint = stack.readBoolean()
        const loanCodes = Dictionary.loadDirect(Dictionary.Keys.BigUint(32), Dictionary.Values.Cell(), stack.readCell())
        const previousRate = stack.readBigNumber()
        const currentRate = stack.readBigNumber()
        const windowDuration = stack.readBigNumber()
        const lastSettledRound = stack.readBigNumber()

        return {
            totalCoins,
            totalTokens,
            totalStaking,
            totalUnstaking,
            totalBorrowersStake,
            deficit,
            parent,
            participations,
            roundsImbalance,
            stopped,
            instantMint,
            loanCodes,
            previousRate,
            currentRate,
            windowDuration,
            lastSettledRound,
            halter: stack.readAddress(),
            governor: stack.readAddress(),
            proposedGovernor: stack.readCellOpt(),
            governanceFee: stack.readBigNumber(),
            borrowerFee: stack.readBigNumber(),
            collectionCodes: Dictionary.loadDirect(
                Dictionary.Keys.BigUint(32),
                Dictionary.Values.Cell(),
                stack.readCell(),
            ),
            billCodes: Dictionary.loadDirect(Dictionary.Keys.BigUint(32), Dictionary.Values.Cell(), stack.readCell()),
            oldParents: Dictionary.loadDirect(Dictionary.Keys.BigUint(256), emptyDictionaryValue, stack.readCellOpt()),
            // Returned last by the getter, whatever their place in storage. Property order is the
            // read order here, so these stay at the bottom of this object.
            midRate: stack.readBigNumber(),
            midRound: stack.readBigNumber(),
            // Appended by 2026-09-19-protocol-set-reward-share. A treasury that has not been upgraded
            // yet returns 26 values, and this reads 0 for it -- meaning ABSENT, because such a treasury
            // has no protocol share at all; every request it holds carries whatever its sender bid.
            //
            // 0 rather than the 1799 the migrator seeds, which was the first choice and was wrong: the
            // migration dry run diffs the before and after states field by field, so a fallback equal to
            // the seeded value made the one field this release adds read the same on both sides, and the
            // rehearsal reported that nothing changed. A sentinel that cannot be a real pre-upgrade
            // value is what lets the diff show the migration. Delete the branch once mainnet is
            // upgraded; see docs/specs/2026-09-07-two-round-rate-window.md for why reading a shape you
            // are about to change has to keep working -- showState and the dry run both run against the
            // OLD contract.
            rewardShare: stack.readBigNumber(),
            totalRequestFees: stack.readBigNumber(),
            // Appended by 2026-09-28-auction-floors-and-forced-accrual.
            minEfficiency: stack.readBigNumber(),
            minRequestStake: stack.readBigNumber(),
            maxStakeLimit: stack.readBigNumber(),
            // Appended by 2026-12-01-seat-fee.
            seatFee: stack.readBigNumber(),
            seatFeeRecipient: stack.readAddressOpt(),
            // Appended by 2026-12-09-seat-fee-auction (indices 33 and 34; 28 and 31 now read 0). A
            // treasury that has not been upgraded yet returns 33 values, and these read -1 -- ABSENT,
            // which no upgraded treasury returns. Delete the branch once mainnet is upgraded: showState
            // and the dry run both read the OLD contract before it.
            minSeatRate: stack.remaining > 0 ? stack.readBigNumber() : -1n,
            poolFloorRate: stack.remaining > 0 ? stack.readBigNumber() : -1n,
            // Appended by the deposit pricing bundle (indices 35-38). A treasury that has not been
            // upgraded yet returns 35 values, and these read -1 -- ABSENT. Delete the branch once
            // mainnet is upgraded: showState and the dry run both read the OLD contract before it.
            lastMeasuredRate: stack.remaining > 0 ? stack.readBigNumber() : -1n,
            previousMeasuredRate: stack.remaining > 0 ? stack.readBigNumber() : -1n,
            margin: stack.remaining > 0 ? stack.readBigNumber() : -1n,
            assumedFine: stack.remaining > 0 ? stack.readBigNumber() : -1n,
        }
    }

    /**
     * A borrower's bid for a round, and which stage of the round it is sitting in.
     *
     * `found` is separate from `stage` on purpose: `ParticipationState.Open` is 0 and so is "nothing
     * here", so a request still in the requests dict would otherwise look identical to a borrower who
     * never bid.
     */
    async getLoanRequest(provider: ContractProvider, roundSince: bigint, borrower: Address): Promise<LoanRequest> {
        const args = new TupleBuilder()
        args.writeNumber(roundSince)
        args.writeAddress(borrower)
        const { stack } = await provider.get('get_loan_request', args.build())
        const found = stack.readBoolean()
        return {
            found,
            // eslint-disable-next-line @typescript-eslint/no-unsafe-enum-assignment -- the chain stores the state as a uint
            stage: Number(stack.readBigNumber()),
            minPayment: stack.readBigNumber(),
            borrowerRewardShare: stack.readBigNumber(),
            loanAmount: stack.readBigNumber(),
            accrueAmount: stack.readBigNumber(),
            stakeAmount: stack.readBigNumber(),
            requestFee: stack.readBigNumber(),
            maxStake: stack.readBigNumber(),
            seatFee: stack.readBigNumber(),
        }
    }

    async getAuctionClose(provider: ContractProvider, roundSince: bigint): Promise<AuctionClose> {
        const tb = new TupleBuilder()
        tb.writeNumber(roundSince)
        const { stack } = await provider.get('get_auction_close', tb.build())
        return {
            status: stack.readBigNumber(),
            close: stack.readBigNumber(),
            baseClose: stack.readBigNumber(),
            participateSince: stack.readBigNumber(),
        }
    }

    async getParticipation(provider: ContractProvider, roundSince: bigint): Promise<Participation> {
        const tb = new TupleBuilder()
        tb.writeNumber(roundSince)
        const { stack } = await provider.get('get_participation', tb.build())
        return {
            // eslint-disable-next-line @typescript-eslint/no-unsafe-enum-assignment -- the chain stores the state as a uint
            state: stack.readNumber(),
            size: stack.readBigNumber(),
            sorted: Dictionary.loadDirect(Dictionary.Keys.BigUint(120), sortedDictionaryValue, stack.readCellOpt()),
            requests: Dictionary.loadDirect(Dictionary.Keys.BigUint(256), requestDictionaryValue, stack.readCellOpt()),
            // internal to the loan decision; returned as the raw cells and never parsed, see Participation
            rejected: stack.readCellOpt(),
            accepted: stack.readCellOpt(),
            accrued: stack.readCellOpt(),
            staked: Dictionary.loadDirect(Dictionary.Keys.BigUint(256), requestDictionaryValue, stack.readCellOpt()),
            recovering: Dictionary.loadDirect(
                Dictionary.Keys.BigUint(256),
                requestDictionaryValue,
                stack.readCellOpt(),
            ),
            totalStaked: stack.readBigNumber(),
            totalRecovered: stack.readBigNumber(),
            currentVsetHash: stack.readBigNumber(),
            stakeHeldFor: stack.readBigNumber(),
            stakeHeldUntil: stack.readBigNumber(),
        }
    }

    async getCollectionAddress(provider: ContractProvider, roundSince: bigint) {
        const tb = new TupleBuilder()
        tb.writeNumber(roundSince)
        const { stack } = await provider.get('get_collection_address', tb.build())
        return stack.readAddress()
    }

    async getBillAddress(provider: ContractProvider, roundSince: bigint, index: bigint) {
        const tb = new TupleBuilder()
        tb.writeNumber(roundSince)
        tb.writeNumber(index)
        const { stack } = await provider.get('get_bill_address', tb.build())
        return stack.readAddress()
    }

    async getLoanAddress(provider: ContractProvider, borrower: Address, roundSince: bigint) {
        const tb = new TupleBuilder()
        tb.writeAddress(borrower)
        tb.writeNumber(roundSince)
        const { stack } = await provider.get('get_loan_address', tb.build())
        return stack.readAddress()
    }

    /**
     * What a `retry_recover_stakes` of this round must carry at today's network prices: the round's `size`
     * times the recover_stake_fee and the treasury's gas for each loan, plus one `max_gas_fee`. A message
     * carrying less is refused with exit 101 (`err.insufficientFee`).
     */
    async getRetryRecoverStakesFee(provider: ContractProvider, roundSince: bigint): Promise<bigint> {
        const tb = new TupleBuilder()
        tb.writeNumber(roundSince)
        const { stack } = await provider.get('get_retry_recover_stakes_fee', tb.build())
        return stack.readBigNumber()
    }

    async getTreasuryFees(provider: ContractProvider, ownershipAssignedAmount: bigint): Promise<TreasuryFees> {
        const tb = new TupleBuilder()
        tb.writeNumber(ownershipAssignedAmount)
        const { stack } = await provider.get('get_treasury_fees', tb.build())
        return {
            requestLoanFee: stack.readBigNumber(),
            depositCoinsFee: stack.readBigNumber(),
            unstakeAllTokensFee: stack.readBigNumber(),
        }
    }

    /**
     * What a deposit is priced with: a deposit of `c` coins (after fees) mints
     * `c * totalTokens / (totalCoins + pendingTake)` tokens, and `deciding` says deposits are refused now.
     */
    async getPendingTake(provider: ContractProvider): Promise<PendingTake> {
        const { stack } = await provider.get('get_pending_take', [])
        return {
            pendingTake: stack.readBigNumber(),
            deciding: stack.readBoolean(),
        }
    }

    async getMaxBurnableTokens(provider: ContractProvider): Promise<bigint> {
        const { stack } = await provider.get('get_max_burnable_tokens', [])
        return stack.readBigNumber()
    }

    async getSurplus(provider: ContractProvider): Promise<bigint> {
        const { stack } = await provider.get('get_surplus', [])
        return stack.readBigNumber()
    }

    async getMaxPunishment(provider: ContractProvider, stake: bigint) {
        const tb = new TupleBuilder()
        tb.writeNumber(stake)
        const { stack } = await provider.get('get_max_punishment', tb.build())
        return stack.readBigNumber()
    }

    async getBalance(provider: ContractProvider): Promise<bigint> {
        const state = await provider.getState()
        return state.balance
    }

    async getState(provider: ContractProvider): Promise<ContractState> {
        return await provider.getState()
    }
}
