import { PublicKey } from '@solana/web3.js';
import { toCanvas } from 'qrcode';
import { DELAY_BLOCKS, PROPOSAL_LIFETIME_SECONDS, proposalInstruction, tokenAddress } from '../client.mjs';
import {
  connectWallet, DEVNET_RPC, findProposalSignature, formatToken, lamports, restoreWallet, simulate, snapshot, sol, stakingValidators,
  submit, tokenBalance, tokenDecimals, tokenUnits, vaultTokens,
} from './chain.js';
import { tokenLogo } from './token-metadata.js';

const element = (id) => document.getElementById(id);
const preview = element('preview');
const settings = element('settings');
const recipientInput = element('recipient');
const demo = { id: 0n, balance: 12_500_000_000n, offset: 0, proposal: null };
const demoBlocksPerSecond = 5;
const demoDelaySeconds = DELAY_BLOCKS / demoBlocksPerSecond;
const exampleRecipient = 'Vote111111111111111111111111111111111111111';
const connectionKey = 'two-tap-vault:devnet-connection';
let wallet;
let current;
let snapshotTime = 0;
let prepared;
let previewRequest = 0;
let signing = false;
let refreshing;
let restoring = false;
let pairingUri = '';
let removeSessionListeners;
const validatorSelect = element('validator');
const validatorStatus = element('validator-status');
let validatorWallet;
const sourceSelect = element('operation');
const tokenSources = element('token-sources');
const tokenStatus = element('token-source-status');
const selectedTokenDetails = element('selected-token-details');
let tokenChoices = new Map();
let loadingTokensFor;
const explorerConfirmed = element('review-explorer-confirmed');
const proposalExplorer = element('proposal-explorer');
const proposalLinkStatus = element('proposal-link-status');
let proposalReview;

function feedback(text, error = false, id = 'feedback') {
  const target = element(id);
  target.textContent = text;
  target.dataset.error = String(error);
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error);
}

function transactionExplorerUrl(signature) {
  return 'https://explorer.solana.com/tx/' + encodeURIComponent(signature) + '?cluster=devnet';
}

function networkNow() {
  return wallet
    ? (current?.networkTime ?? 0) + Math.floor((performance.now() - snapshotTime) / 1000)
    : Math.floor(Date.now() / 1000) + demo.offset;
}

function activeProposal() {
  const state = wallet ? current?.state : demo.proposal;
  return state?.action ? state : null;
}

function duration(seconds) {
  const amount = Math.max(0, seconds);
  return Math.floor(amount / 60) + ':' + String(amount % 60).padStart(2, '0');
}

function proposalWait(proposal, now) {
  if (!wallet) return Math.max(0, (Number(proposal.notBefore) - now) * demoBlocksPerSecond);
  if (proposal.proposedSlot !== null) return current.blocksRemaining;
  return Math.max(0, Number(proposal.notBefore) - now);
}

function syncProposalReview(proposal) {
  const key = proposal && [
    proposal.id, proposal.proposedSlot, proposal.expiresAt, proposal.action.kind,
    proposal.action.recipient.toBase58(), proposal.action.amount, proposal.action.stakeId,
    proposal.action.mint?.toBase58(),
  ].join(':');
  if (!key && !proposalReview) return;
  if (proposalReview?.key === key && proposalReview?.wallet === wallet) return;
  proposalReview = key ? { key, wallet } : undefined;
  explorerConfirmed.checked = false;
  explorerConfirmed.disabled = !!wallet;
  proposalExplorer.hidden = true;
  proposalExplorer.removeAttribute('href');
  proposalLinkStatus.textContent = '';
  proposalLinkStatus.hidden = true;
}

async function loadProposalLink(connected, proposal) {
  const review = proposalReview;
  if (!review || review.signature || review.loading) return;
  review.loading = true;
  proposalLinkStatus.textContent = 'Checking finality and finding the proposal transaction…';
  proposalLinkStatus.hidden = false;
  try {
    const signature = await findProposalSignature(connected, proposal);
    if (review !== proposalReview) return;
    if (!signature) {
      proposalLinkStatus.textContent = 'Waiting for the finalized proposal transaction.';
      return;
    }
    review.signature = signature;
    proposalExplorer.href = transactionExplorerUrl(signature);
    proposalExplorer.hidden = false;
    explorerConfirmed.disabled = false;
    proposalLinkStatus.textContent = '';
    proposalLinkStatus.hidden = true;
  } catch {
    if (review === proposalReview) {
      proposalLinkStatus.textContent = 'Could not find the proposal transaction. Refresh to retry.';
    }
  } finally {
    review.loading = false;
  }
}

function reviewConfirmed() {
  return explorerConfirmed.checked && (!wallet || !!proposalReview?.signature);
}

function tokenName(token) {
  if (token.name && token.symbol && token.name !== token.symbol) return token.name + ' (' + token.symbol + ')';
  return token.name || token.symbol || 'SPL token';
}

async function showSelectedToken() {
  const token = tokenChoices.get(sourceSelect.value);
  selectedTokenDetails.hidden = !token;
  selectedTokenDetails.replaceChildren();
  if (!token) return;
  const icon = document.createElement('span');
  icon.className = 'token-icon';
  icon.setAttribute('aria-hidden', 'true');
  icon.textContent = (token.symbol || token.name || 'SPL').slice(0, 2).toUpperCase();
  const details = document.createElement('span');
  details.className = 'token-details';
  const name = document.createElement('strong');
  name.textContent = tokenName(token);
  const balance = document.createElement('small');
  balance.textContent = 'Balance: ' + formatToken(token.balance, token.decimals);
  const address = document.createElement('code');
  address.textContent = token.mint.toBase58();
  details.append(name, balance, address);
  selectedTokenDetails.append(icon, details);
  const logo = token.logo || await tokenLogo(token.uri);
  if (!logo || !icon.isConnected) return;
  const img = document.createElement('img');
  img.alt = '';
  img.crossOrigin = 'anonymous';
  img.referrerPolicy = 'no-referrer';
  img.addEventListener('load', () => icon.replaceChildren(img), { once: true });
  img.src = logo;
}

async function loadVaultTokens() {
  const connected = wallet;
  if (!connected || loadingTokensFor === connected) return;
  loadingTokensFor = connected;
  tokenStatus.hidden = false;
  tokenStatus.textContent = 'Loading vault tokens…';
  try {
    const tokens = await vaultTokens(connected);
    if (wallet !== connected) return;
    const previousSource = sourceSelect.value;
    const selectedTokenRemoved = tokenChoices.has(previousSource)
      && !tokens.some(({ mint }) => mint.toBase58() === previousSource);
    tokenChoices = new Map(tokens.map((token) => [token.mint.toBase58(), token]));
    tokenSources.replaceChildren(...[...tokenChoices].map(([mint, token]) => new Option(
      token.logo ? token.symbol : tokenName(token) + ' · ' + mint.slice(0, 6) + '…', mint,
    )));
    tokenSources.hidden = tokens.length === 0;
    sourceSelect.value = selectedTokenRemoved ? 'transfer' : previousSource;
    if (selectedTokenRemoved) element('amount').value = '';
    tokenStatus.textContent = selectedTokenRemoved ? 'The selected token is no longer available.' : '';
    showSelectedToken();
  } catch {
    if (wallet !== connected) return;
    tokenStatus.textContent = 'Could not refresh token balances. Use Refresh to try again.';
  } finally {
    if (loadingTokensFor === connected) loadingTokensFor = undefined;
    if (wallet === connected) {
      tokenStatus.hidden = !tokenStatus.textContent;
      render();
    }
  }
}

function render() {
  const initialized = !wallet || !!current?.state;
  const proposal = activeProposal();
  const now = networkNow();
  const pending = proposal && now < Number(proposal.expiresAt);
  const wait = pending ? proposalWait(proposal, now) : null;
  const ready = pending && wait === 0;
  syncProposalReview(pending ? proposal : null);
  element('proposal-checklist').hidden = !pending;
  element('explorer-check').hidden = !wallet;
  element('review-confirmation-text').hidden = !wallet;
  element('demo-confirmation-text').hidden = !!wallet;

  const balance = wallet ? current?.balance : demo.balance;
  element('balance').textContent = balance === undefined ? '—' : sol(balance, 2);
  element('mode').lastChild.textContent = wallet ? ' Devnet connected' : ' Demo mode';
  element('connect').textContent = wallet ? 'Disconnect wallet' : 'Connect wallet';
  element('connected-addresses').hidden = !wallet;
  element('refresh').hidden = !wallet;
  element('staking').hidden = !wallet || !initialized;
  element('proposal-form').hidden = !initialized;
  element('initialize').hidden = !wallet || initialized || !current;
  element('form-heading').textContent = initialized ? 'New withdrawal' : 'Set up your vault';
  element('form-note').textContent = initialized
    ? 'Set the amount and recipient. The first approval records a proposal.'
    : 'Create a vault tied to the connected wallet to use this program.';
  sourceSelect.options[1].disabled = !wallet;
  const withdrawStake = sourceSelect.value === 'withdrawStake';
  const token = tokenChoices.get(sourceSelect.value);
  element('stake-id-label').hidden = !withdrawStake;
  element('withdraw-stake-id').hidden = !withdrawStake;
  element('withdraw-stake-id').required = withdrawStake;
  element('amount-unit').textContent = token?.logo ? token.symbol : token ? 'Tokens' : 'SOL';
  element('review-propose').disabled = !!pending;
  element('empty').hidden = !!proposal;
  element('pending-detail').hidden = !proposal;
  element('pending-badge').textContent = !proposal ? 'No proposal'
    : !pending ? 'Expired' : !ready ? 'Waiting' : reviewConfirmed() ? 'Ready to execute' : 'Review required';
  if (!proposal) return;
  const { action } = proposal;
  element('pending-amount').textContent = displayAmount(action, current?.tokenDecimals);
  element('pending-recipient').textContent = action.recipient.toBase58();
  element('pending-source').textContent = actionSource(action);
  element('pending-mint-row').hidden = !action.mint;
  element('pending-mint').textContent = action.mint?.toBase58() || '';
  const waitingForBlocks = pending && !ready && (!wallet || proposal.proposedSlot !== null);
  element('time-label').textContent = !pending ? 'Window' : ready ? 'Expires in'
    : waitingForBlocks ? 'Blocks remaining' : 'Ready in';
  element('pending-time').textContent = !pending ? 'Closed' : ready ? duration(Number(proposal.expiresAt) - now)
    : waitingForBlocks ? String(wait) : duration(wait);
  element('review-execute').disabled = !ready || !reviewConfirmed();
  element('demo-skip').hidden = !!wallet || !pending || !!ready;
}

async function refresh() {
  const connected = wallet;
  if (!connected) return;
  if (refreshing?.wallet === connected) return refreshing.promise;
  const promise = snapshot(connected);
  refreshing = { wallet: connected, promise };
  try {
    const state = await promise;
    if (wallet !== connected) return;
    current = state;
    snapshotTime = performance.now();
    render();
    const proposal = activeProposal();
    if (proposalReview && proposal) loadProposalLink(connected, proposal);
  } finally {
    if (refreshing?.promise === promise) refreshing = undefined;
  }
}

function savedConnection() {
  try {
    const saved = JSON.parse(localStorage.getItem(connectionKey));
    if (saved && [saved.topic, saved.projectId, saved.programId, saved.rpc].every(
      (value) => typeof value === 'string' && value.length > 0,
    )) return saved;
  } catch {
    // Storage can be blocked or cleared by the browser.
  }
}

function rememberConnection(connected, options) {
  try {
    localStorage.setItem(connectionKey, JSON.stringify({ ...options, topic: connected.session.topic }));
  } catch {
    // The current tab can still use the WalletConnect session.
  }
}

function forgetConnection(topic) {
  try {
    if (savedConnection()?.topic === topic) localStorage.removeItem(connectionKey);
  } catch {
    // The WalletConnect SDK also removes a disconnected or expired session.
  }
}

function useWallet(connected) {
  wallet = connected;
  current = undefined;
  recipientInput.value = '';
  recipientInput.required = false;
  recipientInput.placeholder = 'Defaults to connected wallet';
  element('amount').value = '';
  element('wallet-address').textContent = connected.owner.toBase58();
  element('vault-address').textContent = connected.client.treasury.toBase58();
  element('review-vault-state').textContent = connected.client.config.toBase58();
  const { signClient, session } = connected;
  const endSession = ({ topic }) => {
    if (wallet === connected && topic === session.topic) disconnect();
  };
  signClient.on('session_delete', endSession);
  signClient.on('session_expire', endSession);
  removeSessionListeners = () => {
    signClient.off('session_delete', endSession);
    signClient.off('session_expire', endSession);
  };
  render();
  loadVaultTokens();
  if (element('staking').open) loadValidators();
}

function disconnect() {
  forgetConnection(wallet?.session.topic);
  removeSessionListeners?.();
  removeSessionListeners = undefined;
  wallet = undefined;
  current = undefined;
  prepared = undefined;
  validatorWallet = undefined;
  validatorSelect.options.length = 1;
  validatorSelect.disabled = true;
  validatorStatus.textContent = '';
  validatorStatus.hidden = true;
  tokenChoices.clear();
  tokenSources.replaceChildren();
  tokenSources.hidden = true;
  tokenStatus.textContent = '';
  tokenStatus.hidden = true;
  element('wallet-address').textContent = '';
  element('vault-address').textContent = '';
  sourceSelect.value = 'transfer';
  showSelectedToken();
  recipientInput.value = exampleRecipient;
  recipientInput.required = true;
  recipientInput.placeholder = 'Solana address';
  element('amount').value = '2';
  demo.proposal = null;
  render();
  feedback('Demo mode uses example accounts. No real transactions are sent.');
}

function row(label, value) {
  const container = document.createElement('div');
  const name = document.createElement('dt');
  const entry = document.createElement('dd');
  name.textContent = label;
  entry.textContent = value;
  container.append(name, entry);
  return container;
}

async function review({ title, note, details, instruction, expectation, confirmDemo }) {
  if (preview.open || signing || restoring) return;
  const connected = wallet;
  const request = ++previewRequest;
  prepared = undefined;
  element('preview-title').textContent = title;
  element('preview-note').textContent = note;
  element('preview-details').replaceChildren(...details.map(([label, value]) => row(label, value)));
  element('card-tap-warning').hidden = !connected;
  element('confirm').setAttribute('aria-describedby', connected ? 'card-tap-warning' : 'preview-note');
  element('confirm').textContent = connected ? 'Open wallet to sign' : 'Confirm in demo';
  element('confirm').disabled = true;
  feedback(connected ? 'Simulating the unsigned transaction…' : 'Demo preview. No transaction will be sent.', false, 'preview-status');
  preview.showModal();
  try {
    const result = connected ? await simulate(connected, instruction, expectation) : undefined;
    if (request !== previewRequest || !preview.open || connected !== wallet) return;
    if (connected) {
      element('preview-details').append(
        row('Fee', sol(result.fee) + ' SOL'),
        row('Fee payer', connected.owner.toBase58()),
      );
      if (result.rent > 0n) element('preview-details').append(row('Account rent deposit', sol(result.rent) + ' SOL'));
      feedback('Simulation passed. Confirm to send this transaction to your wallet.', false, 'preview-status');
    }
    prepared = { connected, result, confirmDemo };
    element('confirm').disabled = false;
  } catch (error) {
    if (request === previewRequest && preview.open) feedback(errorText(error), true, 'preview-status');
  }
}

function readStakeId(input) {
  if (!/^\d+$/.test(input)) throw new Error('Enter a positive stake account ID.');
  const id = BigInt(input);
  if (id === 0n || id > 18_446_744_073_709_551_615n) throw new Error('Enter a valid stake account ID.');
  return id;
}

function displayAmount(action, decimals) {
  return action.mint ? formatToken(action.amount, decimals) + ' tokens' : sol(action.amount) + ' SOL';
}

function actionSource(action) {
  if (action.mint) return 'Vault token account';
  return action.kind === 'transfer' ? 'Available SOL' : 'Stake #' + action.stakeId;
}

function actionDetails(action, decimals) {
  const details = [
    ['Amount', displayAmount(action, decimals)],
    ['From', actionSource(action)],
    ['Recipient', action.recipient.toBase58()],
  ];
  if (action.mint) details.push(['Token mint', action.mint.toBase58()]);
  return details;
}

element('proposal-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  try {
    const address = recipientInput.value.trim();
    const recipient = address ? new PublicKey(address) : wallet?.owner;
    if (!recipient) throw new Error('Enter a recipient address.');
    const source = sourceSelect.value;
    const mint = tokenChoices.get(source)?.mint ?? null;
    const kind = mint ? 'transferToken' : source;
    const connected = wallet;
    const inputAmount = element('amount').value.trim();
    const client = connected?.client;
    if (mint && !client) throw new Error('Connect a wallet to withdraw SPL tokens.');
    const [decimals, availableTokens] = mint ? await Promise.all([
      tokenDecimals(connected.connection, mint),
      tokenBalance(connected.connection, tokenAddress(client.treasury, mint)),
    ]) : [null, null];
    if (wallet !== connected || sourceSelect.value !== source) return;
    const amount = mint ? tokenUnits(inputAmount, decimals) : lamports(inputAmount);
    const stakeId = kind === 'withdrawStake' ? readStakeId(element('withdraw-stake-id').value.trim()) : null;
    const action = { recipient, amount, kind, stakeId, mint };
    if (client && (recipient.equals(client.config) || recipient.equals(client.treasury))) {
      throw new Error('Choose a destination outside this vault.');
    }
    if (kind === 'transfer' && amount > (wallet ? current?.balance ?? 0n : demo.balance)) {
      throw new Error('The vault does not have enough available SOL for this amount.');
    }
    if (mint && amount > availableTokens) throw new Error('The vault does not have enough of this token.');
    if (activeProposal() && networkNow() < Number(activeProposal().expiresAt)) {
      throw new Error('An active withdrawal proposal already exists.');
    }
    await review({
      title: 'Review withdrawal proposal',
      note: 'This records the request. The amount stays in the vault until a second approval.',
      details: [
        ...actionDetails(action, decimals),
        ['Execution opens', wallet ? 'Countdown appears after confirmation' : DELAY_BLOCKS + ' blocks after approval'],
        ['Request expires', wallet ? 'Shown after confirmation' : '15 minutes after approval'],
      ],
      instruction: client ? proposalInstruction(client, action) : undefined,
      expectation: mint ? { kind: 'proposeToken' } : undefined,
      confirmDemo() {
        const now = BigInt(networkNow());
        demo.proposal = {
          id: ++demo.id, action, notBefore: now + BigInt(demoDelaySeconds),
          expiresAt: now + BigInt(PROPOSAL_LIFETIME_SECONDS),
        };
        feedback('Demo proposal created. Review the saved details before executing.');
      },
    });
  } catch (error) {
    feedback(errorText(error), true);
  }
});

element('review-execute').addEventListener('click', async () => {
  try {
    await refresh();
    const proposal = activeProposal();
    const now = networkNow();
    if (!proposal || proposalWait(proposal, now) !== 0 || now >= Number(proposal.expiresAt)) {
      throw new Error('This proposal is outside its execution window.');
    }
    if (!reviewConfirmed()) throw new Error('Verify the proposal before signing.');
    const { action, id } = proposal;
    const client = wallet?.client;
    const source = action.mint ? tokenAddress(client.treasury, action.mint)
      : action.kind === 'transfer' ? client?.treasury : client?.stakeAddress(action.stakeId);
    const transferDestination = action.mint ? tokenAddress(action.recipient, action.mint) : action.recipient;
    const amount = displayAmount(action, current?.tokenDecimals);
    const details = [
      ['Proposal', '#' + id],
      [actionSource(action), '−' + amount],
      ['Recipient receives', '+' + amount],
      ['Recipient', action.recipient.toBase58()],
    ];
    if (action.mint) details.push(['Token mint', action.mint.toBase58()]);
    await review({
      title: 'Review withdrawal execution',
      note: 'Compare the saved amount and full recipient address with your intended transfer.',
      details,
      instruction: client?.execute(proposal),
      expectation: { kind: action.mint ? 'executeToken' : 'execute', source, recipient: transferDestination, amount: action.amount },
      confirmDemo() {
        demo.balance -= action.amount;
        demo.proposal = null;
        feedback('Demo withdrawal completed. No real SOL moved.');
      },
    });
  } catch (error) {
    feedback(errorText(error), true);
  }
});

element('demo-skip').addEventListener('click', () => {
  if (wallet || !demo.proposal) return;
  demo.offset += Math.max(0, Number(demo.proposal.notBefore) - networkNow());
  render();
});
explorerConfirmed.addEventListener('change', render);

element('initialize').addEventListener('click', () => {
  if (!wallet) return;
  review({
    title: 'Set up your vault',
    note: 'This creates the vault state account. It requires a network fee and a rent-exempt balance for the account.',
    details: [['Owner', wallet.owner.toBase58()], ['Vault deposit address', wallet.client.treasury.toBase58()]],
    instruction: wallet.client.initialize(),
  });
});

element('stake-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!wallet) return;
  try {
    await refresh();
    const { client } = wallet;
    const kind = element('stake-action').value;
    const target = element('stake-target').value.trim();
    const amount = kind === 'deactivate' ? null : lamports(element('stake-amount').value.trim());
    let details;
    let instruction;
    if (kind === 'delegate') {
      const vote = new PublicKey(target);
      instruction = client.delegate(current.state.lastStakeId + 1n, vote, amount);
      details = [['Delegate to', vote.toBase58()], ['Amount incl. stake account rent', sol(amount) + ' SOL']];
    } else {
      const id = readStakeId(target);
      instruction = kind === 'deactivate' ? client.deactivate(id) : client.returnStake(id, amount);
      details = [['Stake account', client.stakeAddress(id).toBase58()]];
      if (amount !== null) details.push(['Return to vault', sol(amount) + ' SOL']);
    }
    await review({
      title: 'Review native staking action',
      note: 'The vault PDA retains authority over the stake. An external withdrawal requires a separate proposal.',
      details,
      instruction,
    });
  } catch (error) {
    feedback(errorText(error), true);
  }
});

async function loadValidators() {
  const connected = wallet;
  if (!connected || validatorWallet === connected || element('stake-action').value !== 'delegate') return;
  validatorWallet = connected;
  validatorStatus.textContent = 'Loading active validators…';
  validatorStatus.hidden = false;
  try {
    const validators = await stakingValidators(connected.connection);
    if (wallet !== connected) return;
    validatorSelect.append(...validators.map(({ commissionBps, votePubkey }) =>
      new Option(commissionBps / 100 + '% · ' + votePubkey, votePubkey),
    ));
    validatorSelect.disabled = validators.length === 0;
    validatorStatus.textContent = validators.length ? '' : 'No active validators returned by the RPC.';
  } catch {
    if (wallet !== connected) return;
    validatorWallet = undefined;
    validatorStatus.textContent = 'Could not load validators. Enter a vote address below.';
  } finally {
    if (wallet === connected) {
      validatorStatus.hidden = !validatorStatus.textContent || element('stake-action').value !== 'delegate';
    }
  }
}

element('staking').addEventListener('toggle', () => {
  if (element('staking').open) loadValidators();
});
validatorSelect.addEventListener('change', () => {
  element('stake-target').value = validatorSelect.value;
});
element('stake-target').addEventListener('input', () => { validatorSelect.value = ''; });
element('stake-action').addEventListener('change', () => {
  const kind = element('stake-action').value;
  const delegating = kind === 'delegate';
  element('stake-target-label').textContent = delegating ? 'Validator vote address' : 'Stake account ID';
  element('stake-target').value = '';
  validatorSelect.value = '';
  validatorSelect.hidden = !delegating;
  element('validator-label').hidden = !delegating;
  validatorStatus.hidden = !delegating || !validatorStatus.textContent;
  element('stake-amount').required = kind !== 'deactivate';
  element('stake-amount').hidden = kind === 'deactivate';
  element('stake-amount-label').hidden = kind === 'deactivate';
  if (delegating) loadValidators();
});
sourceSelect.addEventListener('change', () => {
  if (wallet) element('amount').value = '';
  showSelectedToken();
  render();
});

element('confirm').addEventListener('click', async () => {
  if (!prepared || signing) return;
  const { connected, result, confirmDemo } = prepared;
  signing = true;
  element('confirm').disabled = true;
  element('close-preview').disabled = true;
  let broadcast;
  try {
    if (connected) {
      feedback('Waiting for wallet approval…', false, 'preview-status');
      await submit(connected, result, (signature) => {
        broadcast = signature;
        feedback('Submitted to devnet. Waiting for confirmation…', false, 'preview-status');
      });
      feedback('Confirmed on devnet.');
      const explorer = document.createElement('a');
      explorer.href = transactionExplorerUrl(broadcast);
      explorer.textContent = ' View transaction';
      element('feedback').append(explorer);
    } else {
      confirmDemo();
    }
    preview.close();
    render();
  } catch (error) {
    feedback(broadcast ? 'Check this submitted transaction before retrying: ' + broadcast
      : errorText(error), true, 'preview-status');
  } finally {
    signing = false;
    prepared = undefined;
    element('close-preview').disabled = false;
    if (connected) {
      try { await Promise.all([refresh(), loadVaultTokens()]); } catch (error) { feedback(errorText(error), true); }
    }
  }
});

element('close-preview').addEventListener('click', () => preview.close());
preview.addEventListener('cancel', (event) => { if (signing) event.preventDefault(); });
preview.addEventListener('close', () => {
  if (!preview.open) {
    prepared = undefined;
    previewRequest += 1;
  }
});

const connectButton = element('connect');
connectButton.addEventListener('click', async () => {
  if (!wallet) { settings.showModal(); return; }
  const connected = wallet;
  const { session, signClient } = connected;
  connectButton.disabled = true;
  try {
    await signClient.disconnect({ topic: session.topic, reason: { code: 6000, message: 'User disconnected' } });
    if (wallet === connected) disconnect();
  } catch (error) {
    feedback(errorText(error), true);
  } finally {
    connectButton.disabled = false;
  }
});

element('close-settings').addEventListener('click', () => settings.close());
element('project-id').value = import.meta.env.VITE_WALLETCONNECT_PROJECT_ID || '';
element('program-id').value = import.meta.env.VITE_DEVNET_PROGRAM_ID || '';
element('rpc-url').value = DEVNET_RPC;
element('settings-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const submitButton = element('pair-start');
  submitButton.disabled = true;
  element('pairing').hidden = true;
  pairingUri = '';
  feedback('Checking Solana devnet and opening WalletConnect…', false, 'pair-status');
  try {
    const options = {
      projectId: element('project-id').value.trim(),
      rpc: element('rpc-url').value.trim(),
      programId: element('program-id').value.trim(),
    };
    const connected = await connectWallet(options, async (uri) => {
      pairingUri = uri;
      await toCanvas(element('qr'), uri, { width: 240, margin: 2 });
      element('pairing').hidden = false;
      feedback('Waiting for wallet approval…', false, 'pair-status');
    });
    rememberConnection(connected, options);
    useWallet(connected);
    settings.close();
    await refresh();
    if (wallet === connected) feedback('Connected to Solana devnet.');
  } catch (error) {
    feedback(errorText(error), true, settings.open ? 'pair-status' : 'feedback');
  } finally {
    submitButton.disabled = false;
    pairingUri = '';
    element('pairing').hidden = true;
  }
});

async function restoreConnection() {
  const saved = savedConnection();
  if (!saved) return;
  restoring = true;
  connectButton.disabled = true;
  element('project-id').value = saved.projectId;
  element('program-id').value = saved.programId;
  element('rpc-url').value = saved.rpc;
  feedback('Restoring the WalletConnect session…');
  try {
    const connected = await restoreWallet(saved);
    if (!connected) {
      forgetConnection(saved.topic);
      feedback('The previous session ended. Connect your wallet again.');
      return;
    }
    useWallet(connected);
    await refresh();
    if (wallet === connected) feedback('Connected to Solana devnet.');
  } catch (error) {
    feedback('Could not restore the wallet connection: ' + errorText(error), true);
  } finally {
    restoring = false;
    connectButton.disabled = false;
  }
}

element('copy-pairing').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(pairingUri);
    feedback('Pairing link copied.', false, 'pair-status');
  } catch (error) {
    feedback(errorText(error), true, 'pair-status');
  }
});

element('address').addEventListener('click', async () => {
  const address = wallet?.client.treasury.toBase58();
  if (!address) return;
  try {
    await navigator.clipboard.writeText(address);
    feedback('Devnet deposit address copied.');
  } catch {
    feedback('Devnet deposit address: ' + address);
  }
});

element('refresh').addEventListener('click', async () => {
  try {
    await Promise.all([refresh(), loadVaultTokens()]);
    feedback('Vault state refreshed from devnet.');
  } catch (error) {
    feedback(errorText(error), true);
  }
});

recipientInput.value = exampleRecipient;
element('amount').value = '2';
render();
restoreConnection();
setInterval(render, 1000);
setInterval(() => {
  const proposal = wallet && activeProposal();
  const waitingForBlocks = proposal?.proposedSlot !== null && current?.blocksRemaining > 0;
  const waitingForLink = proposalReview && !proposalReview.signature && !proposalReview.loading;
  if (proposal && (waitingForBlocks || waitingForLink) && networkNow() < Number(proposal.expiresAt)) {
    refresh().catch(() => {
      // Keep the last observed block count until the RPC responds again.
    });
  }
}, 3000);
