import {
  getEncodedToken,
  getTokenMetadata,
  verifyP2PKSpendingConditions,
  signP2PKProofs,
  Proof,
  CheckStateEnum,
  type ReceiveConfig,
} from "@cashu/cashu-ts";
import {
  copyTextToClipboard,
  delay,
  getWalletWithUnit,
  formatAmount,
  isBlsProof,
  withStaleRetry,
} from "./utils";
import {
  pool,
  getUserRelays,
  getUnclaimedNutZaps,
  getWalletAndInfo,
} from "./nostr";
import { encode as emojiEncode } from "./emoji-encoder";
import toastr from "toastr";
import { handleCashuDonation } from "./cashu-donate";
import { type Event, type EventTemplate } from "nostr-tools";

type ProofEntry = { proof: Proof; eventId: string };
type TokenData = {
  mintUrl: string;
  unit: string;
  token: string;
  timestamp?: number;
};

// DOM ready
jQuery(function ($) {
  // DOM elements
  const $fetchNutZaps = $("#fetch-nutzaps");
  const $tokenList = $("#token-list");
  const $tokenHistoryList = $("#token-history-list");
  const $fetchAllMints = $("#fetch-all-mints");
  const $clearInvalid = $("#mark-invalid-redeemed");
  const $gatheredTokens = $("#new-tokens");
  const $clearHistory = $("#clear-history");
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

  // Init vars
  let pubkey: string;
  let relays: string[];
  let privkeys: string[];
  let nutzapRelays: string[];
  let mints: string[];
  let lockKey: string | null;
  const eventIdsToRedeem = new Set();

  /** Filters out spent proofs from the given proof entries. */
  async function filterUnspentProofs(
    mintUrl: string,
    unit: string,
    proofEntries: ProofEntry[],
  ) {
    const wallet = await getWalletWithUnit(mintUrl, unit);
    const proofs = proofEntries.map((entry) => entry.proof);
    const proofStates = await wallet.checkProofsStates(proofs);
    const spentEntries: ProofEntry[] = [];
    const unspentEntries: ProofEntry[] = [];
    proofEntries.forEach((entry, i) => {
      if (proofStates[i].state === CheckStateEnum.UNSPENT) {
        unspentEntries.push(entry);
      } else {
        spentEntries.push(entry);
      }
    });
    return { spentEntries, unspentEntries };
  }

  /** Signs proofs using private keys from the NIP-60 wallet. */
  async function signProofs(proofEntries: ProofEntry[]) {
    let signedProofs = proofEntries.map((entry) => entry.proof);
    privkeys.forEach((privkey) => {
      signedProofs = signP2PKProofs(signedProofs, privkey);
    });
    return signedProofs;
  }

  /** Processes valid proofs and generates a new token. */
  async function processValidProofs(
    mintUrl: string,
    unit: string,
    validEntries: ProofEntry[],
  ) {
    const validSignedProofs = validEntries.map((entry) => entry.proof);
    const token = getEncodedToken({
      mint: mintUrl,
      proofs: validSignedProofs,
      unit,
    });
    try {
      const wallet = await getWalletWithUnit(mintUrl, unit);
      // The wallet keys unlock nutroot proofs at receive time; NUT-11 proofs
      // are already signed, so passing them is harmless
      const config: ReceiveConfig = privkeys.length
        ? { privkey: privkeys }
        : {};
      // Script-only zaps (NUMS + leaf on the NIP-61 key) have no key path:
      // spend them through their first satisfiable leaf
      const plans = await wallet.planScriptPaths(
        validSignedProofs,
        privkeys.length ? { privkey: privkeys } : undefined,
      );
      if (plans.length) config.scriptPath = plans;
      const newProofs = await withStaleRetry(() =>
        wallet.receive(token, config),
      );
      return getEncodedToken({
        mint: mintUrl,
        proofs: newProofs,
        unit,
      });
    } catch (e) {
      console.error(e);
      return null;
    }
  }

  /** Publishes a kind 7376 Nostr event to redeem proofs. */
  async function publishRedeemEvent() {
    if (typeof window?.nostr?.signEvent === "undefined") {
      throw new Error("Nostr NIP-07 extension not found.");
    }
    const eventArr = Array.from(eventIdsToRedeem);
    const eTags: string[][] = eventArr.map((id) => [
      "e",
      id,
      "", // relay hint
      "redeemed",
    ]) as string[][];
    const event: EventTemplate = {
      kind: 7376,
      content: "",
      tags: eTags,
      created_at: Math.floor(Date.now() / 1000),
    };
    toastr.info(`Marking NutZaps as redeemed`);
    console.log("redeem event:", event);
    await delay(2000);
    const signedEvent: Event = await window.nostr.signEvent(event);
    await Promise.any(pool.publish(nutzapRelays, signedEvent));
  }

  /**
   * Receives proofs, returning a new token if successful.
   * NB: We are being very robust on checking proofs as one bad one
   * will invalidate a token
   */
  async function receiveProofs(
    mintUrl: string,
    unit: string,
    proofEntries: ProofEntry[],
    clearInvalid = false,
  ) {
    const mintHost = new URL(mintUrl).hostname;
    try {
      // Start by filtering for spent proofs
      const { spentEntries, unspentEntries } = await filterUnspentProofs(
        mintUrl,
        unit,
        proofEntries,
      );
      // Add spent proof event IDs to the redeem list
      spentEntries.forEach((entry) => eventIdsToRedeem.add(entry.eventId));
      if (!unspentEntries.length) {
        toastr.warning(`Found a spent ${unit} token from ${mintHost}`);
        return null;
      }
      // Sign unspent proofs and categorize them
      const signedProofs = await signProofs(unspentEntries);
      const validEntries = []; // Format: [{proof, eventId}, ...]
      const invalidEventIds = [];
      for (const [i, proof] of signedProofs.entries()) {
        const eventId = unspentEntries[i].eventId;
        if (isBlsProof(proof)) {
          // Nutroot: the lock lives in the point secret and any signature
          // covers the whole swap, so the keys go to receive, not the proof
          console.log("A nutroot NutZap proof", proof);
          validEntries.push({ proof, eventId });
          continue;
        }
        if (!proof.secret.includes("P2PK")) {
          // Unspent and unlocked proof... rare!
          console.log("An unlocked NutZap proof!", proof);
          validEntries.push({ proof, eventId });
          continue;
        }
        // P2PK proofs should be signed and require one signature + witness
        // or require zero signatures (locktime has expired, no refund keys)
        const n_sigs = verifyP2PKSpendingConditions(proof).main.requiredSigners;
        if (!n_sigs || (n_sigs == 1 && proof.witness)) {
          console.log("Signed NutZap proof", proof);
          validEntries.push({ proof, eventId });
          continue;
        }
        console.log("Not a NutZap compliant proof", proof);
        invalidEventIds.push(eventId);
      }
      // Handle invalid proofs
      if (invalidEventIds.length > 0) {
        toastr.warning(
          `${invalidEventIds.length} proofs couldn’t be redeemed due to missing signatures. Check your NIP-60 wallet setup.`,
        );
        if (clearInvalid) {
          // Add invalid event IDs to redeem set if clearing
          invalidEventIds.forEach((eventId) => eventIdsToRedeem.add(eventId));
        }
      }
      // Process valid proofs and collect their event IDs
      let newToken = null;
      if (validEntries.length > 0) {
        newToken = await processValidProofs(mintUrl, unit, validEntries);
        // A failed receive stays unredeemed for a retry, unless clearing
        if (newToken || clearInvalid) {
          validEntries.forEach((entry) => eventIdsToRedeem.add(entry.eventId));
        } else {
          toastr.error(`Could not redeem ${unit} proofs from ${mintHost}`);
        }
      }
      return newToken;
    } catch (error) {
      console.error(
        `Failed to process ${unit} proofs for mint ${mintHost}:`,
        error,
      );
      toastr.error(`Failed to process ${unit} proofs for mint ${mintHost}`);
      return null;
    }
  }

  /** Helper function to create a token list item with copy buttons. */
  function createTokenListItem(data: TokenData) {
    const metadata = getTokenMetadata(data.token);
    const amount = formatAmount(metadata.amount, data.unit);
    const li = document.createElement("li");
    li.className = data.timestamp ? "history-item" : "";
    li.innerHTML = `
      <span class="copy-token">Copy Token</span>
      <span class="copy-emoji">Copy 🥜</span>
      ${data.timestamp ? `<span>${data.timestamp}</span>` : ""}
      <span class="token"> ${amount} from ${data.mintUrl}</span>
    `;
    li.querySelector(".copy-token")!.addEventListener("click", () => {
      copyTextToClipboard(data.token);
    });
    li.querySelector(".copy-emoji")!.addEventListener("click", () => {
      const emojiToken = emojiEncode("\uD83E\uDD5C", data.token);
      copyTextToClipboard(emojiToken);
    });
    return li;
  }

  /** Displays a list of tokens in the specified target element. */
  function displayTokenList(
    $target: JQuery,
    tokenDataArray: TokenData[],
    emptyMessage?: string,
  ) {
    if (emptyMessage && tokenDataArray.length === 0) {
      $target.html(emptyMessage);
      return;
    }
    const fragment = document.createDocumentFragment();
    tokenDataArray.forEach((tokenData: TokenData) => {
      const li = createTokenListItem(tokenData);
      fragment.appendChild(li);
    });
    $target.empty().append(fragment);
  }

  /** Displays new tokens and saves them to localStorage under a new-tokens key. */
  function displayAndSaveNewTokens(tokens: TokenData[]) {
    // Save to localStorage under a separate key for new tokens
    const newTokensWithTimestamp = tokens.map(({ mintUrl, unit, token }) => ({
      mintUrl,
      unit,
      token,
      timestamp: new Date().toLocaleString().slice(0, -3),
    }));
    const existingNewTokens = JSON.parse(
      localStorage.getItem("cashu-gather-new-tokens") || "[]",
    );
    const updatedNewTokens = [...newTokensWithTimestamp, ...existingNewTokens];
    localStorage.setItem(
      "cashu-gather-new-tokens",
      JSON.stringify(updatedNewTokens),
    );

    // Display in the "Newly Collected Tokens" section
    displayTokenList($tokenList, updatedNewTokens);
    $gatheredTokens.removeClass("hidden");
  }

  /** Moves new tokens to history and clears the new tokens storage. */
  function moveNewTokensToHistory() {
    const newTokens = JSON.parse(
      localStorage.getItem("cashu-gather-new-tokens") || "[]",
    );
    if (newTokens.length === 0) return;

    const existingHistory = JSON.parse(
      localStorage.getItem("cashu-gather-tokens") || "[]",
    );
    const updatedHistory = [...newTokens, ...existingHistory];
    localStorage.setItem("cashu-gather-tokens", JSON.stringify(updatedHistory));

    // Clear the new tokens storage
    localStorage.removeItem("cashu-gather-new-tokens");
  }

  /** Loads and displays token history from localStorage. */
  function loadTokenHistory() {
    const history = JSON.parse(
      localStorage.getItem("cashu-gather-tokens") || "[]",
    );
    displayTokenList(
      $tokenHistoryList,
      history,
      "<p class='center'>No gathered tokens found.</p>",
    );
  }

  /** Loads and displays new tokens from localStorage. */
  function loadNewTokens() {
    const newTokens = JSON.parse(
      localStorage.getItem("cashu-gather-new-tokens") || "[]",
    );
    displayTokenList($tokenList, newTokens);
    if (newTokens.length > 0) {
      $gatheredTokens.removeClass("hidden");
    }
  }

  /** Processes a single mint-unit pair. */
  async function processMintUnit(
    mintUrl: string,
    unit: string,
    proofEntries: ProofEntry[],
    clearInvalid: boolean,
  ): Promise<TokenData | null> {
    const mintHost = new URL(mintUrl).hostname;
    try {
      const newToken = await receiveProofs(
        mintUrl,
        unit,
        proofEntries,
        clearInvalid,
      );
      if (newToken) {
        toastr.success(`Gathered a ${unit} token from ${mintHost}`);
        return { mintUrl, unit, token: newToken } as TokenData;
      }
    } catch (error) {
      console.error(`Error processing ${mintUrl}, ${unit}:`, error);
      toastr.error(`Failed to process ${unit} proofs from ${mintHost}`);
    }
    return null;
  }

  // Main fetch handler
  $fetchNutZaps.on("click", async () => {
    if (
      typeof window?.nostr?.signEvent === "undefined" ||
      typeof window?.nostr?.getPublicKey === "undefined"
    ) {
      throw new Error("Nostr NIP-07 extension not found.");
    }
    $fetchNutZaps.prop("disabled", true).text("Fetching...");
    try {
      toastr.info("Fetching NIP-60 wallet...");
      pubkey = await window.nostr.getPublicKey();
      relays = await getUserRelays(pubkey);
      ({
        privkeys,
        mints,
        pubkey: lockKey,
        relays: nutzapRelays,
      } = await getWalletAndInfo(pubkey, relays));
      if (!privkeys.length || !lockKey || !nutzapRelays.length) {
        toastr.error("Wallet could not be loaded, or does not exist.");
        return;
      }

      // Read checkbox states
      const fetchAllMints = $fetchAllMints.is(":checked");
      const clearInvalid = $clearInvalid.is(":checked");

      let proofStore;
      try {
        // Pass !fetchAllMints as strictMints (true = NutZap mints only, false = all mints)
        proofStore = await getUnclaimedNutZaps(
          pubkey,
          relays,
          nutzapRelays,
          !fetchAllMints ? mints : [],
          true,
        ); // inc toastr
      } catch (error) {
        console.error("Failed to gather unclaimed NutZaps:", error);
        toastr.error("Failed to gather unclaimed NutZaps");
        throw error;
      }
      const tokenPromises = [];
      for (const [mintUrl, units] of Object.entries(proofStore)) {
        for (const [unit, proofEntries] of Object.entries(units)) {
          tokenPromises.push(
            processMintUnit(mintUrl, unit, proofEntries, clearInvalid),
          );
        }
      }
      const resolved: (TokenData | null)[] = await Promise.all(tokenPromises);
      const tokens: TokenData[] = resolved.filter(
        (item): item is TokenData => item !== null,
      );
      if (tokens.length > 0) {
        displayAndSaveNewTokens(tokens);
      } else {
        toastr.info("No new NutZaps found.");
      }

      // Publish a redeem event with all processed event IDs
      if (eventIdsToRedeem.size > 0) {
        await publishRedeemEvent();
        eventIdsToRedeem.clear(); // reset
      }
    } catch (error) {
      console.error("Error in fetch-nutzaps:", error);
      toastr.error("Failed to gather and process NutZaps");
    } finally {
      $fetchNutZaps.prop("disabled", false).text("Gather Unclaimed NutZaps");
    }
  });

  // Clear History handler
  $clearHistory.on("click", () => {
    localStorage.removeItem("cashu-gather-tokens");
    loadTokenHistory();
    toastr.success("Token history cleared.");
  });

  // Persist checkbox states
  $fetchAllMints.prop(
    "checked",
    JSON.parse(localStorage.getItem("fetch-all-mints") || "true"),
  );
  $clearInvalid.prop(
    "checked",
    JSON.parse(localStorage.getItem("mark-invalid-redeemed") || "false"),
  );
  $fetchAllMints.on("change", () => {
    localStorage.setItem(
      "fetch-all-mints",
      $fetchAllMints.is(":checked").toString(),
    );
  });
  $clearInvalid.on("change", () => {
    localStorage.setItem(
      "mark-invalid-redeemed",
      $clearInvalid.is(":checked").toString(),
    );
  });

  // Initialize
  moveNewTokensToHistory(); // Move any existing new tokens to history on page load
  loadTokenHistory(); // Load the history
  loadNewTokens(); // Load any new tokens that were saved but not yet moved
});
