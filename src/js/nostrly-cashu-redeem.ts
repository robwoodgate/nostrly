// Imports
import {
  getEncodedToken,
  getTokenMetadata,
  hasP2PKSignedProof,
  verifyMintSignatures,
  verifyP2PKSpendingConditions,
  isP2PKSpendAuthorised,
  Amount,
  MeltChangeError,
  Wallet,
  Proof,
  CashuNip07,
  type MeltProofsConfig,
  signP2PKProofs,
  bytesToHex,
} from "@cashu/cashu-ts";
import {
  debounce,
  describeNutrootLeaf,
  describeV3KeyPath,
  doConfettiBomb,
  getNutrootLeaves,
  getWalletWithUnit,
  formatAmount,
  getSatsAmount,
  getTokenAmount,
  getErrorMessage,
  isBlsProof,
  withStaleRetry,
} from "./utils";
import {
  convertP2PKToNpub,
  getContactDetails,
  getNostrExtensionKeys,
  getV3SpendConfig,
  maybeConvertNsecToP2PK,
  signNip60Proofs,
  signWithNip07,
} from "./nostr";
import { nip19 } from "nostr-tools";
import bech32 from "bech32";
import toastr from "toastr";
import { decode as emojiDecode } from "./emoji-encoder";
import { handleCashuDonation } from "./cashu-donate";

declare const nostrly_ajax: {
  relays: string[];
};

// Cashu Redeem
jQuery(function ($) {
  // Init vars
  let wallet: Wallet | undefined;
  let mintUrl: string;
  let unit: string = "sat";
  let proofs: Proof[];
  let tokenAmount: Amount;
  let pastedKey = ""; // captured on paste; the field itself is blanked at once
  let nip07Pubkey: string | undefined; // 02-prefixed, once the extension is asked
  let nip07Privkeys: string[] = []; // NIP-60 wallet keys unlocked via the extension
  let params = new URL(document.location.href).searchParams;
  let autopay = decodeURIComponent(params.get("autopay") ?? "");

  // DOM elements
  const $lnurl = $("#lnurl");
  const $token = $("#token");
  const $tokenStatus = $("#tokenStatus");
  const $lightningStatus = $("#lightningStatus");
  const $pkey = $("#pkey");
  const $pkeyWrapper = $("#pkeyWrapper");
  const $pkeyLabel = $("#pkeyWrapper label");
  const $useNip07 = $("#use-nip07");
  const $tokenRemover = $("#tokenRemover");
  const $lnurlRemover = $("#lnurlRemover");
  const $redeemButton = $("#redeem");
  const $donateCashu = $("#donate_cashu");

  // Donation input
  $donateCashu.on("paste", () => {
    setTimeout(async () => {
      handleCashuDonation(
        $donateCashu.val() as string,
        "Cashu Redeem Donation",
      );
      $donateCashu.val("");
    }, 200);
    console.log("donation");
  });

  // Reset vars
  // keepKey: the re-check was triggered by the key itself, so leave it be
  const resetVars = function (keepKey = false) {
    wallet = undefined;
    mintUrl = "";
    unit = "sat";
    proofs = [];
    tokenAmount = Amount.zero();
    $tokenStatus.text("");
    $lightningStatus.text("");
    $tokenRemover.addClass("hidden");
    $pkeyWrapper.hide();
    $useNip07.addClass("hidden");
    if (!keepKey) {
      pastedKey = "";
      $pkey.val("");
    }
    $redeemButton.prop("disabled", true);
  };

  // Helpers to get invoice from Lightning address | LN URL
  const isLnurl = (address: string) =>
    address.split("@").length === 2 ||
    address.toLowerCase().startsWith("lnurl1");
  const getInvoiceFromLnurl = async (
    address = "",
    amount: Amount | number = 0,
  ) => {
    try {
      if (!address) throw "Error: address is required!";
      const sats = Amount.from(amount);
      if (sats.isZero()) throw "Error: amount is required!";
      if (!isLnurl(address)) throw "Error: invalid address";
      // LNURL minSendable/maxSendable are in millisats (integer)
      const msats = sats.multiplyBy(1000);
      let data = {
        tag: "",
        minSendable: 0,
        maxSendable: 0,
        callback: "",
        pr: "",
      };
      if (address.split("@").length === 2) {
        const [user, host] = address.split("@");
        const response = await fetch(
          `https://${host}/.well-known/lnurlp/${user}`,
        );
        if (!response.ok) throw "Unable to reach host";
        const json = await response.json();
        if (json.status === "ERROR") throw json.reason || "LNURL service error";
        data = json;
      } else {
        const dataPart = bech32.decode(address, 20000).words;
        const requestByteArray = bech32.fromWords(dataPart);
        const host = new TextDecoder().decode(new Uint8Array(requestByteArray));
        const response = await fetch(host);
        if (!response.ok) throw "Unable to reach host";
        const json = await response.json();
        data = json;
      }
      if (
        data.tag == "payRequest" &&
        msats.inRange(data.minSendable, data.maxSendable)
      ) {
        const response = await fetch(
          `${data.callback}?amount=${msats.toString()}`,
        );
        if (!response.ok) throw "Unable to reach host";
        const json = await response.json();
        console.log("pr:>>", json.pr);
        return json.pr ?? new Error("Unable to get invoice");
      } else throw "Host unable to make a lightning invoice for this amount.";
    } catch (e) {
      console.error(e);
      return "";
    }
  };

  // Helper to process the Cashu Token
  const processToken = async (event?: JQuery.Event, keepKey = false) => {
    if (event) event.preventDefault();
    resetVars(keepKey);
    $tokenRemover.removeClass("hidden");
    $tokenStatus.text("Checking token, one moment please...");
    try {
      let tokenEncoded = $token.val() as string;
      if (!tokenEncoded) {
        return;
      }
      // Decode emoji if needed
      if (!tokenEncoded.startsWith("cashu")) {
        const decoded = emojiDecode(tokenEncoded);
        if (decoded) {
          tokenEncoded = decoded;
          $token.val(decoded);
        }
      }
      // Decode token
      const metadata = getTokenMetadata(tokenEncoded);
      if (!metadata.mint || !metadata.proofAmounts.length) {
        throw "Token format invalid";
      }
      // Extract token data, open wallet
      mintUrl = metadata.mint;
      unit = metadata.unit;
      wallet = await getWalletWithUnit(mintUrl, unit); // Load wallet
      const token = wallet.decodeToken(tokenEncoded);
      const originalProofs = token.proofs ?? [];
      console.log("token :>> ", token);
      console.log("proofs :>>", originalProofs);
      // Filter proofs whose DLEQ doesn't verify against the mint's keys.
      // Proofs without DLEQ data, or under unknown keysets, pass through and
      // let the mint decide. A DLEQ failure here means the mint never signed
      // the proof, so the value is unrecoverable.
      const keysetById = new Map(
        wallet.keyChain.getAllKeys().map((k) => [k.id, k]),
      );
      // v3 proofs pairing-verify without DLEQ data; only pre-v3 proofs
      // lacking a DLEQ pass through to the mint's judgement
      const { invalid } = await verifyMintSignatures(
        originalProofs.filter(
          (p) => (p.dleq || isBlsProof(p)) && keysetById.has(p.id),
        ),
        (id) => keysetById.get(id)!,
      );
      const dleqVerified = originalProofs.filter(
        (p) => !invalid.some((i) => i.proof === p),
      );
      if (!dleqVerified.length) {
        throw "Token cannot be verified — the mint did not sign these proofs";
      }
      // Check remaining proofs are not spent
      const { unspent } = await wallet.groupProofsByState(dleqVerified);
      console.log("unspentProofs :>>", unspent);
      // All proofs spent?
      if (!unspent.length) {
        // Is this our saved token? If so, remove it
        const lstoken = localStorage.getItem("nostrly-cashu-token");
        if (lstoken == tokenEncoded) {
          localStorage.removeItem("nostrly-cashu-token");
        }
        throw "Token already spent";
      }
      proofs = unspent;
      // If either filter dropped proofs, rebuild the token and notify the user.
      const dleqDropped = originalProofs.length - dleqVerified.length;
      const spentDropped = dleqVerified.length - unspent.length;
      if (dleqDropped || spentDropped) {
        $token.val(
          getEncodedToken({
            mint: mintUrl,
            unit: unit,
            proofs,
          }),
        );
        const notices: string[] = [];
        if (dleqDropped) {
          const droppedAmount = getTokenAmount(originalProofs).subtract(
            getTokenAmount(dleqVerified),
          );
          notices.push(
            `${dleqDropped} proof${dleqDropped > 1 ? "s" : ""} (${droppedAmount} ${unit}) could not be verified by the mint — those funds are unrecoverable`,
          );
        }
        if (spentDropped) {
          notices.push(
            `${spentDropped} proof${spentDropped > 1 ? "s" : ""} already spent`,
          );
        }
        $lightningStatus.text(`(${notices.join("; ")} — new token generated)`);
      }
      tokenAmount = getTokenAmount(proofs);
      // Check if proofs are P2PK locked
      const lockedProofs = proofs.filter(function (k) {
        return k.secret.includes("P2PK");
      });
      const hasP2BK = proofs.some((p) => p?.p2pk_e);
      if (lockedProofs.length) {
        // they are... so inspect all spending pathways
        console.log("P2PK locked proofs found:>>", lockedProofs);
        const proof = lockedProofs[0];
        const verification = verifyP2PKSpendingConditions(proof);
        const { lockState, locktime } = verification;
        const mainPubkeys = verification.main.pubkeys;
        const refundPubkeys = verification.refund.pubkeys;
        const mainRequiredSigners = verification.main.requiredSigners;
        const refundRequiredSigners = verification.refund.requiredSigners;
        const refundPathActive =
          lockState === "EXPIRED" && refundPubkeys.length > 0;

        const getSignedKeys = (keys: string[]): string[] => {
          return keys.filter((pubkey) => hasP2PKSignedProof(pubkey, proof));
        };

        const mainSignedPubkeys = getSignedKeys(mainPubkeys);
        const refundSignedPubkeys = getSignedKeys(refundPubkeys);
        const mainRemaining = Math.max(
          mainRequiredSigners - mainSignedPubkeys.length,
          0,
        );
        const refundRemaining = Math.max(
          refundRequiredSigners - refundSignedPubkeys.length,
          0,
        );

        const updateContactName = (
          id: string,
          npub: string,
          p2pkey: string,
          relays: string[],
        ) => {
          getContactDetails(npub, relays).then(({ name, hexpub }) => {
            if (name) {
              const nip61 = hexpub != p2pkey.slice(2) ? "(NIP-61)" : "(NPUB)";
              $(`#${id}`).replaceWith(
                `<a href="https://njump.me/${npub}" target="_blank">${name}</a> ${nip61}`,
              );
            } else if (hasP2BK) {
              $(`#${id}`).append(" (P2BK)");
            }
          });
        };

        const mainKeyholders: string[] = [];
        for (const pub of mainPubkeys) {
          const npub = convertP2PKToNpub(pub);
          const keyId = `main-${npub}`;
          mainKeyholders.push(
            `<span id="${keyId}">${pub.slice(0, 12)}...${pub.slice(-12)}</span>`,
          );
          updateContactName(keyId, npub, pub, nostrly_ajax.relays);
        }

        const refundKeyholders: string[] = [];
        for (const pub of refundPubkeys) {
          const npub = convertP2PKToNpub(pub);
          const keyId = `refund-${npub}`;
          refundKeyholders.push(
            `<span id="${keyId}">${pub.slice(0, 12)}...${pub.slice(-12)}</span>`,
          );
          updateContactName(keyId, npub, pub, nostrly_ajax.relays);
        }

        const lines: string[] = [];
        lines.push(`Token is P2PK locked`);
        if (lockState === "PERMANENT") {
          lines.push("Locktime: permanently locked (no expiry)");
        } else if (lockState === "ACTIVE") {
          lines.push(
            `Locktime: active until ${new Date(locktime * 1000).toLocaleString().slice(0, -3)}`,
          );
        } else {
          lines.push("Locktime: expired");
        }

        lines.push(
          `Locktime MultiSig: ${mainSignedPubkeys.length}/${mainRequiredSigners} signatures (${mainPubkeys.length} eligible)`,
        );

        if (mainKeyholders.length) {
          lines.push(`Locktime Pubkeys: ${mainKeyholders.join(", ")}`);
        }

        if (refundPubkeys.length) {
          if (refundPathActive) {
            lines.push(
              `Refund MultiSig: active (${refundSignedPubkeys.length}/${refundRequiredSigners} signatures, ${refundPubkeys.length} eligible)`,
            );
          } else {
            lines.push(
              "Refund MultiSig: configured, becomes active after locktime expiry",
            );
          }
          lines.push(`Refund Pubkeys: ${refundKeyholders.join(", ")}`);
        } else if (lockState === "EXPIRED" && mainRequiredSigners === 0) {
          lines.push(
            "Unlocked: locktime expired and no refund keys (anyone can spend)",
          );
        }

        if (verification.success) {
          if (refundPathActive && mainRemaining === 0) {
            lines.push(
              "Spendable now. Locktime MultiSig is valid, and Refund MultiSig is also available.",
            );
          } else {
            lines.push(
              `Spendable now via ${verification.path.toLowerCase()} pathway.`,
            );
          }
        } else {
          const reminders = [
            mainRemaining > 0 ? `${mainRemaining} more for main` : null,
            refundPathActive && refundRemaining > 0
              ? `${refundRemaining} more for refund`
              : null,
          ].filter(Boolean);
          if (reminders.length) {
            lines.push(`Need ${reminders.join("; ")}.`);
          }
        }

        const activePathThresholds = [mainRequiredSigners];
        if (refundPathActive) {
          activePathThresholds.push(refundRequiredSigners);
        }
        const minActiveThreshold = Math.min(...activePathThresholds);
        if (!verification.success && minActiveThreshold > 1) {
          $lightningStatus.html(lines.join("<br>"));
          if (lockState === "ACTIVE" && Number.isFinite(locktime)) {
            throw `This token needs multisig until ${new Date(locktime * 1000).toLocaleString().slice(0, -3)}. Please use Cashu Witness to unlock, or wait for lock expiry.`;
          }
          throw "This token needs multisig signatures. Please use Cashu Witness to unlock.";
        }

        // A blinded (P2BK) key can only be derived from a private key: the
        // extension cannot sign for one itself, but its NIP-60 wallet keys can
        const nostr = window?.nostr;
        const haveKeys = Boolean(pastedKey) || nip07Privkeys.length > 0;
        const extensionSigns = Boolean(nostr) && CashuNip07.canSignP2PK(nostr!);
        if (hasP2BK ? !haveKeys : !extensionSigns && !haveKeys) {
          // The lock summary is a to-do list: only useful while something is
          // still outstanding
          $lightningStatus.html(lines.join("<br>"));
          // Offer the wallet rather than prompting it uninvited, as v3 does
          const canTryExtension =
            typeof nostr?.nip44?.decrypt !== "undefined" && !nip07Pubkey;
          $useNip07.toggleClass("hidden", !canTryExtension);
          $pkeyWrapper.show();
          // The stock label assumes no extension; here one may be present and
          // simply unable to sign for a blinded key
          $pkeyLabel.text(
            hasP2BK && nostr
              ? "Blinded keys need a private key: enter it to unlock this token"
              : "Enter the private key that unlocks this token",
          );
          $tokenStatus.html(
            canTryExtension
              ? "Try your Nostr extension, or enter your private key."
              : hasP2BK
                ? "Enter your private key to unlock P2BK proofs."
                : "Enter your private key or enable a <em>nip60</em> compatible Nostr Extension.",
          );
          return;
        }
        $useNip07.addClass("hidden");
      }
      // v3 (nutroot) proofs: the lock is a tree inside the point secret and
      // any signature covers the whole melt, so keys are passed at melt time
      const v3Proofs = proofs.filter(isBlsProof);
      if (v3Proofs.length && !lockedProofs.length) {
        const proof = v3Proofs[0];
        const keyPath = describeV3KeyPath(proof);
        const leaves = getNutrootLeaves(proof);
        let spendable = true;
        if (keyPath.kind !== "bearer") {
          const keys = v3SpendKeys();
          const [spend] = wallet.spendOptions(
            [proof],
            keys.length ? { privkey: keys } : undefined,
          );
          spendable =
            spend.canSpendKeyPath ||
            spend.script.some(
              (o) =>
                o.satisfiable ||
                (!!nip07Pubkey && CashuNip07.completesLeaf(o, nip07Pubkey)),
            );
        }
        if (spendable) {
          // The lock details read as a to-do list, so once it is satisfied
          // they only describe work that is already done
          $useNip07.addClass("hidden");
        } else {
          const lines: string[] = [
            "Nutroot token: the lock is hidden inside the token secret",
          ];
          lines.push(keyPath.text);
          leaves.forEach((leaf, i) =>
            lines.push(`Leaf ${i + 1}: ${describeNutrootLeaf(leaf)}`),
          );
          $lightningStatus.html(lines.join("<br>"));
          // A stealth lock is indistinguishable, so we cannot tell whose it is:
          // offer the extension rather than prompting it uninvited, since its
          // NIP-60 wallet may hold the (NIP-61) key this derives from. Kept
          // visible after a failed try, as the extension may have been locked.
          const hasExtension =
            typeof window?.nostr?.getPublicKey !== "undefined";
          $useNip07.toggleClass("hidden", !hasExtension);
          $pkeyWrapper.show();
          $pkeyLabel.text(
            nip07Pubkey
              ? "Your Nostr extension cannot unlock this token: enter its private key"
              : "Enter the private key that unlocks this token",
          );
          $tokenStatus.html(
            hasExtension && !nip07Pubkey
              ? "Try your Nostr extension, or enter the private key that unlocks this token."
              : "Enter your private key to unlock this token.",
          );
          if (!pastedKey) {
            return;
          }
          throw "This token cannot be redeemed with that key. Please use Cashu Witness to inspect and unlock it first.";
        }
      }
      let mintHost = new URL(mintUrl).hostname;
      $tokenStatus.text(
        `Token value ${formatAmount(tokenAmount, unit)} from the mint: ${mintHost}`,
      );
      // Enable redeem button if lnurl is already set
      if ($lnurl.val() as string) {
        $redeemButton.prop("disabled", false);
      }
      // Autopay?
      if (autopay && ($lnurl.val() as string).length) {
        // Clear URL params if this is a repeat (eg: page refresh)
        let lastpay = localStorage.getItem("nostrly-cashu-last-autopay");
        if (lastpay == ($lnurl.val() as string)) {
          window.location.href =
            window.location.origin + window.location.pathname;
          return; // belt+braces
        }
        await makePayment();
      }
    } catch (e) {
      let errMsg = getErrorMessage(e);
      console.error(e);
      if (
        errMsg.startsWith("InvalidCharacterError") ||
        errMsg.startsWith("SyntaxError:")
      ) {
        errMsg = "Invalid Token!";
      }
      $tokenStatus.text(errMsg);
    }
  };

  // Every key a v3 spend can use here: pasted, plus NIP-60 via the extension
  const v3SpendKeys = (): string[] => {
    const pasted = maybeConvertNsecToP2PK(pastedKey);
    return [...(pasted ? [pasted] : []), ...nip07Privkeys];
  };

  // Puts proofs back in the token field, and its saved copy, for another try.
  // Autopay is switched off first, so a failing melt is never retried by itself.
  const restoreToken = async (restored: Proof[]) => {
    const newToken = getEncodedToken({ mint: mintUrl, unit, proofs: restored });
    localStorage.setItem("nostrly-cashu-token", newToken);
    autopay = "";
    $token.val(newToken);
    await processToken();
  };

  // Sign proofs if any are locked
  const signProofs = async (proofs: Proof[]) => {
    const lockedProofs = proofs.some((p) => p.secret.includes("P2PK"));
    if (!lockedProofs) return proofs; // nothing to do
    $lightningStatus.text(`Signing locked proofs...`);
    // Sign P2PK proofs using NIP-60 wallet keys
    proofs = await signNip60Proofs(proofs);
    // Sign P2PK proofs using NIP-07
    proofs = await signWithNip07(proofs);
    console.log("signed proofs :>>", proofs);
    // Sign P2PK proofs using private key
    let privkey = pastedKey;
    if (privkey && privkey.startsWith("nsec1")) {
      const { type, data } = nip19.decode(privkey);
      // NB: nostr-tools doesn't hex string nsec automatically
      if (type === "nsec" && data.length === 32) {
        privkey = bytesToHex(data);
      }
    }
    if (privkey) {
      proofs = signP2PKProofs(proofs, privkey);
    }
    // console.log("privkey:>>", privkey);
    // Double check the signatures to make sure proofs are fully signed
    for (const proof of proofs) {
      try {
        if (!isP2PKSpendAuthorised(proof)) {
          console.warn("Proof is not signed properly!", proof);
        }
      } catch (e) {
        const msg = getErrorMessage(e);
        console.warn("Proof is not signed properly!", proof);
        console.warn(msg);
      }
    }
    return proofs;
  };

  // Melt the token and send the payment
  const makePayment = async (event?: JQuery.Event) => {
    if (event) event.preventDefault();
    if (!wallet) {
      throw new Error("Wallet was not initialized");
    }
    $lightningStatus.text("Attempting payment...");
    try {
      // Prepare to fetch an LN invoice and melt the token
      let invoice = "";
      let address = ($lnurl.val() as string) ?? "";
      let meltQuote = null;
      if (isLnurl(address)) {
        try {
          // LN invoices are in sats, so a non-sat token needs a rate: ask the
          // mint what the whole token is worth via a throwaway mint quote
          let toSats = (amount: Amount): Amount => amount;
          if ("sat" != unit) {
            console.log(
              `Token is in ${unit}. Estimating melt invoice value...`,
            );
            // Quotes are now locked (NUT-20); this one is estimation-only and
            // never paid, so force a throwaway key that costs no counter
            const { pubkey: throwawayPub } = await wallet.createQuoteLockKey({
              random: true,
            });
            const mintQuote = await wallet.createMintQuoteBolt11(
              tokenAmount,
              throwawayPub,
            );
            const estSats = Amount.from(getSatsAmount(mintQuote.request));
            console.log("Token worth in sats :>>", estSats.toString());
            toSats = (amount: Amount): Amount =>
              amount.scaledBy(estSats, tokenAmount);
          }
          // Melt as much as the proofs allow, so only unused routing reserve
          // comes back as change. The mint's fee_reserve shrinks with the
          // amount, so re-quote until the target stops moving.
          let target = wallet.maxSpendableAfterFees(proofs);
          for (let attempt = 0; attempt < 3 && !target.isZero(); attempt++) {
            invoice = await getInvoiceFromLnurl(address, toSats(target));
            if (!invoice)
              throw new Error(`Could not get an invoice from ${address}`);
            meltQuote = await wallet.createMeltQuoteBolt11(invoice);
            console.log("meltQuote :>> ", meltQuote);
            target = wallet.maxSpendableAfterFees(
              proofs,
              meltQuote.fee_reserve,
            );
            if (target.greaterThanOrEqual(meltQuote.amount)) break;
            meltQuote = null; // the reserve ate into it: re-quote smaller
          }
          if (!meltQuote) {
            throw new Error("Token amount too low to cover the mint's fees");
          }
        } catch (e) {
          let msg = getErrorMessage(e);
          console.error("Error generating invoice:", msg);
          throw e;
        }
      } else {
        invoice = address;
        meltQuote = await wallet.createMeltQuoteBolt11(invoice);
        console.log("invoice :>> ", invoice);
        console.log("meltQuote :>> ", meltQuote);
      }
      // wallet and tokenAmount let us know processToken succeeded
      // If so, check invoice can be covered by the tokenAmount
      if (!wallet || !invoice || tokenAmount.isZero()) throw "OOPS!";
      const amountToSend = meltQuote.amount.add(meltQuote.fee_reserve);
      if (amountToSend.isZero()) {
        throw "Invoice amount is too small to send";
      }
      if (tokenAmount.lessThan(amountToSend)) {
        throw `Not enough to pay the invoice: needs ${formatAmount(meltQuote.amount, unit)} + ${formatAmount(meltQuote.fee_reserve, unit)}`;
      }
      // Sign P2PK proofs if needed
      proofs = await signProofs(proofs);

      $lightningStatus.text(
        `Sending ${formatAmount(meltQuote.amount, unit)} (plus ${formatAmount(meltQuote.fee_reserve, unit)} network fees) via Lightning`,
      );

      // Melt the token using the quote. Overpayment comes back as NUT-08
      // change, but a keyset rotation mid-melt can strand it, so a large
      // surplus is swapped down first and only the fee reserve rides the melt
      let meltResponse;
      const w = wallet; // narrowed reference for the retry closure
      // v3 inputs sign the transaction itself, so the key goes in the config
      // of whichever operation spends them rather than onto the proofs
      let meltConfig: MeltProofsConfig | undefined;
      if (proofs.some(isBlsProof)) {
        meltConfig = await getV3SpendConfig(
          wallet,
          proofs,
          v3SpendKeys(),
          nip07Pubkey,
        );
      }
      let meltProofs = proofs;
      let keep: Proof[] = [];
      // 10% is a guess at where the swap fee beats the rotation risk
      const surplus = tokenAmount.subtract(amountToSend);
      if (surplus.greaterThan(tokenAmount.floorPercent(10))) {
        $lightningStatus.text("Swapping down to the invoice amount...");
        const cfg = meltConfig;
        ({ keep, send: meltProofs } = await withStaleRetry(() =>
          w.send(amountToSend, proofs, { ...cfg, includeFees: true }),
        ));
        meltConfig = undefined; // the swap outputs are bearer proofs
      }
      try {
        meltResponse = await withStaleRetry(() =>
          w.meltProofsBolt11(meltQuote, meltProofs, meltConfig),
        );
      } catch (e) {
        if (!(e instanceof MeltChangeError)) {
          // The swap spent the pasted token, so its replacement must not be lost
          if (meltProofs !== proofs) {
            await restoreToken([...keep, ...meltProofs]);
            throw new Error(
              `${getErrorMessage(e).replace(/\.$/, "")}. Your token was swapped: the field now holds its replacement`,
              { cause: e },
            );
          }
          throw e;
        }
        // The melt was paid but the change could not be built; rebuild it
        // from the quote's signatures rather than losing the balance
        const sigs = e.quote.change ?? [];
        await wallet.ensureOperableKeysets(sigs.map((s) => s.id));
        meltResponse = {
          quote: e.quote,
          change: wallet.createMeltChangeProofs(e.outputData, sigs),
        };
      }
      console.log("meltResponse :>> ", meltResponse);
      if (meltResponse.quote) {
        $lightningStatus.text("Payment successful!");
        doConfettiBomb();
        // Tokenize our change (overpayment)
        const change = [...keep, ...meltResponse.change];
        if (change.length > 0) {
          $lightningStatus.text("Success! Preparing your change token...");
          let newToken = getEncodedToken({
            mint: mintUrl,
            unit: unit,
            proofs: change,
          });
          console.log("change token :>> ", newToken);
          localStorage.setItem("nostrly-cashu-token", newToken);
          setTimeout(() => {
            $token.val(newToken);
            $token.trigger("input");
          }, 5000);
        }
        // Update last autopay destination
        if (autopay) {
          localStorage.setItem("nostrly-cashu-last-autopay", invoice);
        }
        // Reset form. The keys have done their job: drop them rather than
        // leave spend authority sitting in the page
        pastedKey = "";
        nip07Privkeys = [];
        nip07Pubkey = undefined;
        $pkey.val("");
        $token.val("");
        $redeemButton.prop("disabled", true);
        $lnurlRemover.addClass("hidden");
        $lnurl.val("");
      } else {
        $lightningStatus.text("Payment failed");
      }
    } catch (e) {
      const msg = getErrorMessage(e);
      console.error(e);
      $lightningStatus.text("Payment failed: " + msg);
    }
  };

  // Event Listeners
  $tokenRemover.on("click", (e) => {
    e.preventDefault();
    $token.val("");
    resetVars();
  });
  $lnurlRemover.on("click", (e) => {
    e.preventDefault();
    $lnurl.val("");
    $lnurlRemover.addClass("hidden");
    $redeemButton.prop("disabled", true);
  });
  $token.on("input", processToken);
  // Captured and blanked at once, so the key never lingers in the DOM
  $pkey.on("paste", () => {
    setTimeout(() => {
      pastedKey = ($pkey.val() as string).trim();
      $pkey.val("");
      if (pastedKey) void processToken(undefined, true);
    }, 100); // let the pasted value land
  });
  $useNip07.on("click", async () => {
    try {
      $useNip07.prop("disabled", true);
      const before = nip07Privkeys.length;
      ({ pubkey: nip07Pubkey, privkeys: nip07Privkeys } =
        await getNostrExtensionKeys());
      if (!nip07Privkeys.length) {
        toastr.warning(
          before
            ? "No further keys found in your NIP-60 wallet"
            : "No NIP-60 wallet keys found for this extension",
        );
      }
      await processToken(undefined, true);
    } catch (e) {
      toastr.error(getErrorMessage(e, "Nostr extension failed"));
      console.error(e);
    } finally {
      $useNip07.prop("disabled", false);
    }
  });
  $lnurl.on("input", () => {
    if ($lnurl.val() as string) {
      $lnurlRemover.removeClass("hidden");
      $redeemButton.prop("disabled", false);
    } else {
      $lnurlRemover.addClass("hidden");
      $redeemButton.prop("disabled", true);
    }
  });
  $pkey.on(
    "input",
    debounce(() => {
      $lnurl.trigger("input");
    }, 200),
  );
  $redeemButton.on("click", async (event) => {
    makePayment(event);
    $redeemButton.prop("disabled", true);
  });

  // Allow auto populate fields
  const token = decodeURIComponent(params.get("token") ?? "");
  const lstoken = localStorage.getItem("nostrly-cashu-token");
  const to = decodeURIComponent(
    params.get("ln") || params.get("lightning") || params.get("to") || "",
  );
  if (token) {
    // Try URL token first...
    $(".preamble").hide();
    $token.val(token);
    processToken();
  } else if (lstoken) {
    // ... Saved change second
    $(".preamble").hide();
    $token.val(lstoken);
    processToken();
  }
  if (to) {
    $(".preamble").hide();
    $lnurl.val(to);
    $lnurl.trigger("input");
  }
});
