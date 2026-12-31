# Deployments

Every mainnet deployment of the Hipo contracts, newest first. Add a row after each one (see
[After a deploy](#after-a-deploy)). What each release changed is in [`CHANGELOG.md`](../CHANGELOG.md),
and how it was run is in [`scripts/upgrade_treasury.md`](../scripts/upgrade_treasury.md).

This page replaces the Telegram channel `@hipo_deploy` (2023-10-08 to 2026-12-23). Its posts were
copied here on 2026-12-23 and checked against the chain:

- Every transaction exists and succeeded.
- Every v2 treasury code hash is the code the treasury ran after that transaction.
- Each v2 treasury deploy's code before matches the previous deploy's code after, counting the
  deploys found on the chain below, so none is missing since 2024-03-17.
- Two dates were wrong in the channel: the upgrades to `48d47fa2…` and `6cd64455…` ran on
  2026-08-25 and 2026-09-21, not on 08-20 and 09-07.
- The channel missed one upgrade, 2026-09-09 (`22d7118e…`), and eight earlier deploys, most of them
  migration steps (see [Unlogged deploys](#unlogged-deploys-before-2026-08-25)).

How to read the tables:

- **Time** is UTC, from the chain.
- **Git** is the commit the deploy was run from. The contract code in it can be older than the commit.
- **Tx** is the transaction that started the deploy, on the signing wallet. The treasury's own
  transaction follows a few seconds later.
- **Code hash** is the hash of the code the contract runs afterwards. `npm run verify` checks it
  against a local build.

## Addresses

| Contract                 | Address                                            | Since      | Note                                          |
| ------------------------ | -------------------------------------------------- | ---------- | --------------------------------------------- |
| Treasury (v2)            | `EQCLyZHP4Xe8fpchQz76O-_RmUhaVc_9BAoGyJrwJrcbz2eZ` | 2024-03-17 | live                                          |
| Parent (hGRAM master)    | `EQDPdq8xjAhytYqfGSX8KcFWIReCufsB9Wdg0pLlYSO_h76w` | 2024-03-21 | live                                          |
| Librarian                | `Ef-KhrzdZChlJiLZj2e1noxqrZ1rL6kGA4FWfW0SNhIfWKVV` | 2024-03-18 | live, masterchain                             |
| Burner                   | `EQDcjZDWvotoVE0X4HSdt2pR3b2sBZ4XikzSVSdPiqdQMLRK` | 2026-09-09 | live; GRAM → hGRAM → HPO → burn               |
| Burner (first)           | `EQAGPJMxJ73OLpHUgQhI5YeQe2ZuAuUQ-4f_zfN4rV2Fl6Jp` | 2026-09-05 | replaced on 2026-09-09                        |
| Parent (first v2 parent) | `EQC_jgnSXeKZuY7rEE2gF43xh4FgUHCCXeycNPXSL39luA7K` | 2024-03-18 | replaced on 2024-03-21                        |
| Treasury (v1)            | `EQBNo5qAG8I8J6IxGaz15SfQVB-kX98YhKV_mT36Xo5vYxUa` | 2023-10-29 | first treasury; runs `d19adb14…` (not logged) |

Wallet, loan, bill and collection contracts have no fixed address: an instance is deployed per
user or per validation round. Their code is listed under [Other code](#other-code).

## Treasury v2 upgrades

| Time                | Git       | Code hash                                                          | Tx                                                                                                                | Release                                              |
| ------------------- | --------- | ------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| 2026-12-31 11:56:53 | `b89ea09` | `5eb93420bffe3308b22e6fa0cd8057b3ff97cb62607fd49e4a21775ce6cfff35` | [`16fc8ea1…`](https://tonviewer.com/transaction/16fc8ea1f208d38799b4185dac74863774f133d5b780b929feefbe6be7e59546) | A postponed unstake never runs out of gas            |
| 2026-12-30 16:56:22 | `1903c51` | `ae42bacdc9084e3522f7c41f8f27979dec550f1d47c3f861bd581f00724a5445` | [`06cb4269…`](https://tonviewer.com/transaction/06cb4269d265a344dddc6589431d22d452c4caaeec1c1de22c7b6d1ea438facf) | Revisions pay their own cost, rates only go up       |
| 2026-12-24 17:10:37 | `1dcc88a` | `1383982e4f8fbdef3bc5791e0877ccb74445cfb515332ef8f60880b01dffb29f` | [`835917db…`](https://tonviewer.com/transaction/835917db209933d77db7fb31773c6e38f0ecc54e529864eaaf483985849e0528) | Non-bounceable Loan messages (storage-debt fix)      |
| 2026-12-23 08:50:13 | `0c0bdd6` | `4a3e7b3bd8881cdfa2c261033bd5bb65c79d40ad36444f1b956fd277a15d6695` | [`ec9a48c1…`](https://tonviewer.com/transaction/ec9a48c13055ed4e8c9fb16d8350966a0bbb9f39613a714759ecb7e231547723) | Recovery retry, fine charging, stored maximum stake  |
| 2026-12-16 09:19:58 | `45c7585` | `bd1bec3cca450337ba3697d38ce664ba34b897680d753e354f65ca93afda03aa` | [`c18b1290…`](https://tonviewer.com/transaction/c18b129060da362d46ebb5d1662566b5b373860338359f6a98f9ecb48d83bdcd) | Loan size limits, share-only top-up, deposit pricing |
| 2026-12-11 19:38:10 | `5c13bd3` | `7cc8610979975320ace5b6500b2ab43874104f0d2f04449e33755942b645ace2` | [`46b8ef5e…`](https://tonviewer.com/transaction/46b8ef5e07a3f11a21e202cc67bd08d47e00887940cee6a32886dd4faa2f9dea) | The seat fee auction                                 |
| 2026-12-04 12:38:49 | `ceaf476` | `b8a49e8704cad887db9a7b4f0ad42aa5d752bd6c42f389cb0e9bbee8f3a4e9f4` | [`2498b8b6…`](https://tonviewer.com/transaction/2498b8b6f6dbbd8668561970a7b68a636fd31c176b233d06e537a4b4a894c6b9) | The seat fee                                         |
| 2026-11-28 05:36:45 | `36baa0e` | `e968bebeeb1a8e71f5aba0611ec90e00bfc14b67b72d481356d95143326b4d9c` | [`840d9b8a…`](https://tonviewer.com/transaction/840d9b8a88ef0d3ee8c7a5afec66106d2818b9229c6ebd1aae57366d723fcd1d) | Deposits priced after the owing rounds settle        |
| 2026-11-22 09:33:56 | `357998f` | `5f22ab654edd76d8e96cbf1740d981fe1e78c9493f008b613d839d219f520b8a` | [`ff59b661…`](https://tonviewer.com/transaction/ff59b661b05f16dfec220d4172f9dfa5b65fc1bf308d57ab6a6d108fe4eccc39) | Soft close of the loan auction                       |
| 2026-09-29 13:02:29 | `6126439` | `36179377e9cbc69dd7259a76ce67a7a2021ea577a850c8719ef940b6b8f0a9cf` | [`43d2529c…`](https://tonviewer.com/transaction/43d2529cbb6e9d8166a0bfc241541a1798a4dad410839169851b3613b8d42de1) | Auction floors and forced accrual                    |
| 2026-09-26 08:49:57 | `43b8dfb` | `54d84afcf4201d5db915cf4cbc16a74f7d50df1ea71aa7e259e2b0fb9e134e59` | [`00eb9d6a…`](https://tonviewer.com/transaction/00eb9d6a78c3eb2f8f478696204b4881b2d58ce8744446f9533bbb8b1b011143) | A borrower-set cap on the stake                      |
| 2026-09-26 03:29:35 | `6656829` | `f003de4b9ab34a61dd7d70a0a68a5faaf6ac0a8821ff2d720f9fecf8dd71475d` | [`ef04279f…`](https://tonviewer.com/transaction/ef04279f0af7a4146af69c61a8276dbf05442cb8dee9a93f8e0cda0350cb3a5e) | Accrued capital priced at the bid's own rate         |
| 2026-09-21 14:19:35 | `5667ef9` | `6cd64455cf733d84a56da540b1ad757e966bdbe8146fe32d52c01efc038a8c6c` | [`8ca1bd43…`](https://tonviewer.com/transaction/8ca1bd43e374eb6433e83b261e1357e73b77146c14b993338a41d114fc7f0f44) | Reward share set by the protocol                     |
| 2026-09-09 11:01:25 | `08ba9b7` | `22d7118ecc29fdab794f99a4111b503e20d995ceec725eca6d6da5808b05acc8` | [`14af36a8…`](https://tonviewer.com/transaction/14af36a88a32cf82ad1c04f9dbf0589c8cd8b49c75a8607800b50fef26cfe678) | Burner repointed (not in the channel)                |
| 2026-09-07 16:43:06 | `8573253` | `430d16608514e5b924e6abc8621820dc4b5328baab456a71fc114e2e6d978dd6` | [`10ffefa6…`](https://tonviewer.com/transaction/10ffefa6253d037b5f7e126327bf3e5253fa0ac2170a0c9e85543c8ca93e8afe) | Two-round rate window                                |
| 2026-09-06 14:49:38 | `1aed716` | `572a7f2fa7b767fd4d1913d1b4136be3b034b9edd628be027370859a84edd065` | [`718ef44b…`](https://tonviewer.com/transaction/718ef44b66afd5efd001c8838a840bc0fcc3b5b60ee26050d074f707e1278c0d) | Round duration published                             |
| 2026-09-05 17:29:33 | `0a638d8` | `613a0184bbce5d6729a7fa77fad1e9dcd4b7b58998b2eb4237ecf1352f9f463e` | [`9722cf28…`](https://tonviewer.com/transaction/9722cf28d0be9a08b869bf51638d11aa2433f583dc0d3e621567113236e00696) | Borrower fee and the HPO burn                        |
| 2026-08-25 08:37:57 | `1adb5db` | `48d47fa20efa18bd99c5d49228d132e07023b345b8c56a5746f106e5a6cadfe0` | [`62a20eef…`](https://tonviewer.com/transaction/62a20eef6efcbe2599f4aa664aab4c8998246b86c301311b457a2fdc4a4c9723) | Deficit field                                        |
| 2026-08-20 08:31:46 | `461c474` | `966d5606af61ec8fc2d4ccdf3ea07688e8d80ad0b610669eca3b1e84a79ea55c` | [`1c4c34e3…`](https://tonviewer.com/transaction/1c4c34e3dbb12734a1042ceacb07d4988e0c6a78f4d98b2f13c346d121f4b40a) | Earlier changes, 2026-07-16 to 08-24                 |
| 2026-08-18 06:56:10 | `f967d4b` | `e03dfc6f5834ae1fd8824ee9fbba41167fd0bf126476b5058b46c5dc4b61a642` | [`ce24a89d…`](https://tonviewer.com/transaction/ce24a89d556796140bc1ee79132e742ecf753e32ff32905287cb02c61dcfa8d3) | Earlier changes, 2026-07-16 to 08-24                 |
| 2026-07-19 06:51:45 | `aa7724b` | `d908ad842ca1b30faf4e26e29515dec01c444048381be31f01aff3a563c531a4` | [`8511a42e…`](https://tonviewer.com/transaction/8511a42eb3333aa99cccd5107cbf256b068c02fb1c3c3d98b5f273acef6536c3) | Earlier changes, 2026-07-16 to 08-24                 |
| 2026-07-14 13:35:41 | `3a724a2` | `7943083571ddb781dc1462af23fd40c7539948909679ebde6d66559ce2b140cf` | [`e0a971b7…`](https://tonviewer.com/transaction/e0a971b7a43186c5c43e27d3f2d7393abad365db7aaed70805ca8bc2a835f5ac) | before the changelog                                 |
| 2026-05-02 09:38:34 | `99fcd25` | `234682616b70138cb6d55be146ac0456ba79c2fad788f224b63058ddb5057bf2` | [`eff3b791…`](https://tonviewer.com/transaction/eff3b79139751c96a4bf1c8097d92acb4f6d4f50f8026c67849fbc4a8721a02f) | before the changelog                                 |
| 2024-03-17 11:16:15 | `faba9eb` | `19cf2e91b5624a0b346507bd2d994c517b4422cee93f4712357faf97c9c0d9a0` | [`a5364cc1…`](https://tonviewer.com/transaction/a5364cc11912d18ea3b652f7661602b96cf5c8a1a2a4068465c11ac47b70519d) | first deploy of the v2 treasury                      |

In-flight Loans at the 2026-12-24 upgrade, read from a liteserver at 17:21 UTC (masterchain block
113940804), for storage debt (`docs/specs/2026-12-24-loan-messages-non-bounceable.md`): all 11 Loans of
rounds 1798065928 (held, 6 loans) and 1798131464 (validating, 5 loans) were active, each with a balance of
0.98308 GRAM, no recorded debt and no unpaid rent. None needed a top-up.

### Unlogged deploys before 2026-08-25

Until the Deficit field release, a storage migration went out in two deploys: first a treasury
carrying the migration in `upgrade_data`, then the plain code with `upgrade_data` reset. The channel
logged only the second. These are the deploys it did not log, found on the chain by following the
code hash; most are such first steps. The Tx column here is the treasury's own transaction.

| Time                | Code before → after       | Treasury tx                                                                                                       | Followed by                           |
| ------------------- | ------------------------- | ----------------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| 2026-08-18 05:52:13 | `d908ad84…` → `84dc5167…` | [`0dc1089c…`](https://tonviewer.com/transaction/0dc1089cccd8b4942cb7285cc5cbf838adf1dcce2c0e375ba502c895b72fa35e) | 2026-08-18 06:56:10                   |
| 2026-07-19 06:48:34 | `79430835…` → `a1eeea27…` | [`a49419b1…`](https://tonviewer.com/transaction/a49419b111989d26e3e001c82d277d221761c9e9e37fa6c9ff5e0659973d289b) | 2026-07-19 06:51:45                   |
| 2026-07-14 13:29:25 | `79430835…` → `b39520bf…` | [`74d9ddfc…`](https://tonviewer.com/transaction/74d9ddfc227e817ff6aecd75604dc810a206d3860b15afc5b6ed819d0a76323c) | 2026-07-14 13:35:41                   |
| 2026-07-13 19:03:21 | `f70b89ef…` → `79430835…` | [`e98e38d9…`](https://tonviewer.com/transaction/e98e38d919fb6ba021747953d767c5b7b83f807d80b56954ac86e577f5b50683) | the code logged on 07-14, a day early |
| 2026-07-13 12:22:27 | `23468261…` → `f70b89ef…` | [`635800cc…`](https://tonviewer.com/transaction/635800cceac4c0c897f0b70dc79da1a9dc2408f811338fca7c49a1e9213ae1fc) | 2026-07-13 19:03:21                   |
| 2026-05-02 09:09:19 | `2c85d4b4…` → `339945d4…` | [`cb68a44c…`](https://tonviewer.com/transaction/cb68a44c3051e13d378c406845c70defc77639e8560809cbc2e2f2eea65eaabe) | 2026-05-02 09:38:34                   |
| 2026-05-02 09:02:42 | `e1505553…` → `2c85d4b4…` | [`dffdadf1…`](https://tonviewer.com/transaction/dffdadf149227759f7d116b8b00f8f103521fabf34f1a8bb9a6454698c98727b) | 2026-05-02 09:09:19                   |
| 2026-05-02 08:42:42 | `19cf2e91…` → `e1505553…` | [`9627de81…`](https://tonviewer.com/transaction/9627de81438f0e7afebfc1732ba7896c9139f8c4c2bcd83e259f9d86d6ef2a4f) | 2026-05-02 09:02:42                   |

## Treasury v1 upgrades

The first treasury, `EQBNo5qA…`. From the channel; each transaction was checked on the chain, the
code hashes were not.

| Time                | Git       | Code hash                                                          | Tx                                                                                                                |
| ------------------- | --------- | ------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| 2024-03-18 14:49:48 | `e40a0e2` | `6c928764b4e0457c420afd30bd029c1bbd5f02623acd887e9a0539fc27cf3093` | [`33d49637…`](https://tonviewer.com/transaction/33d49637af2a8ed6b4e3da9740d732176d006e44951ccfd3398e566cb28cd166) |
| 2023-11-04 13:35:30 | `46fec86` | `a722079e09ef10e474f966b7eb52560ba3ee00f27c3874cd0b384a544a888695` | [`ac9eec11…`](https://tonviewer.com/transaction/ac9eec11628f48872fdf06a135aa68d201b81ef6265ebfc8c556f80b4c3ef4a0) |
| 2023-10-30 15:08:55 | `78e4584` | `578181ebdf2416adeba7b1905fdd5b76956829d92270efc3449797f4c5cd84a5` | [`565b6a28…`](https://tonviewer.com/transaction/565b6a281141739192be3fdb2a2efdf25c252d3097aa9882f0455c05435ac64f) |
| 2023-10-30 06:41:15 | `f843816` | `642f3066a0fa4fd1c4e4b3491e647d9baab3420983edcd18fbe190980874685b` | [`8273469f…`](https://tonviewer.com/transaction/8273469f3826a6ae86cf2bbab49ecd2c6f0119a7751663b5dcc069fbec07baae) |
| 2023-10-29 13:19:08 | `b928571` | `d175d87a24d0d7777b0eba4998ca5aa0e16653dc852c374818aa726a6a6b1c65` | [`a9ca2716…`](https://tonviewer.com/transaction/a9ca27160a6b658021ef08e95320538ae47c5b60513234a9cef1ab5025022315) |

## Other code

Code hashes of the contracts without a fixed address, and of the parent and librarian. The date is
when it was logged. All from the channel except the 2026-12-23 loan code, which was read from the
treasury's `loan_codes`.

| Logged     | Contract   | Code hash                                                          | Note                                                      |
| ---------- | ---------- | ------------------------------------------------------------------ | --------------------------------------------------------- |
| 2026-12-23 | loan       | `ebf8672fa851e27cd75674b10b985d50a5cf436bac774957d47dc10d4767b2ee` | full code, not a library; loans of rounds from 1798131464 |
| 2026-07-13 | collection | `47e3f09c1c5eedeea976998302cdbc9d97cc0ef455b5fd5683b21f8429336381` |                                                           |
| 2026-07-13 | bill       | `9cd184654ffd748b8e8903846cc146d5082803849b1efa353faa81ba686eafae` |                                                           |
| 2024-04-02 | bill       | `b79bd205f18c356092a907ca31fe0e379bde1b86a4caf36d8797849038ab2a7a` |                                                           |
| 2024-03-21 | wallet     | `68df0e0f417fa5e23a61ea59ccc06009f4c687b612e9a5b6c992ab4628b181ab` | with the parent `EQDPdq8x…`                               |
| 2024-03-21 | parent     | `44377ca68af877b8f26f47f153d6a2d2de134f120348d10d016cf51c00aaf019` | `EQDPdq8x…`; the code both parents still run              |
| 2024-03-18 | loan       | `e0b8d215d20c17d64c8fcb07afe64a4314f0f26f72855136a7bcc5f6fe7f5426` |                                                           |
| 2024-03-18 | bill       | `5f87521f495c0af9a270f8849818077c340728d2f4ea78dba2543a2477250e9d` |                                                           |
| 2024-03-18 | collection | `53dfecdf9a84e1e88a835a660c754e2592a40239c32c53f630db653e4ab3faa6` |                                                           |
| 2024-03-18 | wallet     | `b78373ba05508fb61beea80089f373ddc1829c3f8c34f711dfb814f4f56500d3` | with the first v2 parent                                  |
| 2024-03-18 | parent     | `44377ca68af877b8f26f47f153d6a2d2de134f120348d10d016cf51c00aaf019` | `EQC_jgnS…`                                               |
| 2024-03-18 | librarian  | `cb1cdae5c512e6b1ca17d1b14514d20ec9dc91e6ba0591cd28a3eb071627f628` | the code the librarian still runs                         |
| 2023-10-30 | loan       | `329f70e8e61178bad64e3036c30890a6abc740bcacf90fb30a8fe9e043e83ce8` | v1                                                        |
| 2023-10-30 | wallet     | `8dc55c74d79634b47c99d7d0eeb31aa5ed343d85662542c6c7a6b307eb951ceb` | v1                                                        |
| 2023-10-29 | loan       | `0c25c192f469f1f5efd2da4cd5624ad017a4fffeb63e8a5b1e6f6aeab8b4cc8f` | v1                                                        |
| 2023-10-29 | wallet     | `a8e5f91885719df36aaa0359b127caf954ac6b91889b3f38597fbfaa02be427f` | v1                                                        |

## After a deploy

In the same commit as the changelog entry that records the release:

1. Add a row at the top of the right table. Take the time and the starting transaction from the
   chain (the treasury's transaction, then its trace root on tonviewer), the code hash from the
   chain, and the git hash from `git rev-parse --short HEAD` in the clone the deploy ran from.
2. For a new contract address, or new code for a contract without an address, add it under
   Addresses or Other code.
3. Run `npm run verify` and write in the changelog entry that the source is verified.
