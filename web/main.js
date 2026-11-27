import './style.css';
import { PublicKey } from '@solana/web3.js';
import { toCanvas } from 'qrcode';
import { connectWallet, DEVNET_RPC, lamports, simulate, snapshot, sol, submit } from './chain.js';

const element = (id) => document.getElementById(id);
const preview = element('preview');
const settings = element('settings');
const demo = { id: 0n, balance: 12_500_000_000n, offset: 0, proposal: null };
const exampleRecipient = 'Vote111111111111111111111111111111111111111';
let wallet;
let current;
let snapshotTime = 0;
let prepared;
let previewRequest = 0;
let signing = false;
let refreshing = false;
let pairingUri = '';

function feedback(text, error = false, id = 'feedback') {
  const target = element(id);
  target.textContent = text;
  target.dataset.error = String(error);
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error);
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

function render() {
  const initialized = !wallet || !!current?.state;
  const proposal = activeProposal();
  const now = networkNow();
  const pending = proposal && now < Number(proposal.expiresAt);
  const ready = pending && now >= Number(proposal.notBefore);

  const balance = wallet ? current?.balance : demo.balance;
  element('balance').textContent = balance === undefined ? '—' : sol(balance, 2);
  element('mode').lastChild.textContent = wallet ? ' Devnet connected' : ' Demo mode';
  element('connect').textContent = wallet ? 'Disconnect wallet' : 'Connect wallet';
  element('address').hidden = !wallet || !initialized;
  element('refresh').hidden = !wallet;
  element('staking').hidden = !wallet || !initialized;
  element('proposal-form').hidden = !initialized;
  element('initialize').hidden = !wallet || initialized || !current;
  element('form-heading').textContent = initialized ? 'New withdrawal' : 'Set up your vault';
  element('form-note').textContent = initialized
    ? 'Set the amount and recipient. The first approval records a proposal.'
    : 'Create a vault tied to the connected wallet to use this program.';
  element('operation').options[1].disabled = !wallet;
  const withdrawStake = element('operation').value === 'withdrawStake';
  element('stake-id-label').hidden = !withdrawStake;
  element('withdraw-stake-id').hidden = !withdrawStake;
  element('withdraw-stake-id').required = withdrawStake;
  element('review-propose').disabled = !!pending;
  element('empty').hidden = !!proposal;
  element('pending-detail').hidden = !proposal;
  element('pending-badge').textContent = !proposal ? 'No proposal'
    : !pending ? 'Expired' : ready ? 'Ready to execute' : 'Waiting';
  if (!proposal) return;
  const { action } = proposal;
  element('pending-amount').textContent = sol(action.amount) + ' SOL';
  element('pending-recipient').textContent = action.recipient.toBase58();
  element('pending-source').textContent = action.kind === 'transfer'
    ? 'Available SOL' : 'Stake #' + action.stakeId;
  element('time-label').textContent = !pending ? 'Window' : ready ? 'Expires in' : 'Ready in';
  element('pending-time').textContent = !pending ? 'Closed'
    : duration(Number(ready ? proposal.expiresAt : proposal.notBefore) - now);
  element('review-execute').disabled = !ready;
  element('demo-skip').hidden = !!wallet || !pending || !!ready;
}

async function refresh() {
  if (!wallet || refreshing) return;
  refreshing = true;
  const connected = wallet;
  try {
    const state = await snapshot(connected);
    if (wallet !== connected) return;
    current = state;
    snapshotTime = performance.now();
    render();
  } finally {
    refreshing = false;
  }
}

function disconnect() {
  wallet = undefined;
  current = undefined;
  prepared = undefined;
  element('operation').value = 'transfer';
  element('recipient').value = exampleRecipient;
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
  if (preview.open || signing) return;
  const connected = wallet;
  const request = ++previewRequest;
  prepared = undefined;
  element('preview-title').textContent = title;
  element('preview-note').textContent = note;
  element('preview-details').replaceChildren(...details.map(([label, value]) => row(label, value)));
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

function actionDetails(action) {
  return [
    ['Amount', sol(action.amount) + ' SOL'],
    ['From', action.kind === 'transfer' ? 'Available SOL' : 'Stake #' + action.stakeId],
    ['Recipient', action.recipient.toBase58()],
  ];
}

element('proposal-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  try {
    const recipient = new PublicKey(element('recipient').value.trim());
    const amount = lamports(element('amount').value.trim());
    const kind = element('operation').value;
    const stakeId = kind === 'withdrawStake' ? readStakeId(element('withdraw-stake-id').value.trim()) : null;
    const action = { recipient, amount, kind, stakeId };
    const client = wallet?.client;
    if (client && (recipient.equals(client.config) || recipient.equals(client.treasury))) {
      throw new Error('Choose a destination outside this vault.');
    }
    if (kind === 'transfer' && amount > (wallet ? current?.balance ?? 0n : demo.balance)) {
      throw new Error('The vault does not have enough available SOL for this amount.');
    }
    if (activeProposal() && networkNow() < Number(activeProposal().expiresAt)) {
      throw new Error('Complete or cancel the active withdrawal first.');
    }
    await review({
      title: 'Review withdrawal proposal',
      note: 'This records the request. The amount stays in the vault until a second approval.',
      details: [...actionDetails(action), ['Execution opens', '90 seconds after approval'], ['Request expires', 'One hour after approval']],
      instruction: kind === 'transfer' ? client?.proposeTransfer(recipient, amount)
        : client?.proposeWithdrawStake(stakeId, recipient, amount),
      confirmDemo() {
        const now = BigInt(networkNow());
        demo.proposal = { id: ++demo.id, action, notBefore: now + 90n, expiresAt: now + 3600n };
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
    if (!proposal || networkNow() < Number(proposal.notBefore) || networkNow() >= Number(proposal.expiresAt)) {
      throw new Error('This proposal is outside its execution window.');
    }
    const { action, id } = proposal;
    const client = wallet?.client;
    const source = action.kind === 'transfer' ? client?.treasury : client?.stakeAddress(action.stakeId);
    await review({
      title: 'Review withdrawal execution',
      note: 'Compare the saved amount and full recipient address with your intended transfer.',
      details: [
        ['Proposal', '#' + id],
        [action.kind === 'transfer' ? 'Available SOL' : 'Stake #' + action.stakeId, '−' + sol(action.amount) + ' SOL'],
        ['Recipient receives', '+' + sol(action.amount) + ' SOL'],
        ['Recipient', action.recipient.toBase58()],
      ],
      instruction: client?.execute(proposal),
      expectation: { kind: 'execute', source, recipient: action.recipient, amount: action.amount },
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

element('cancel').addEventListener('click', async () => {
  const proposal = activeProposal();
  if (!proposal) return;
  await review({
    title: 'Cancel withdrawal?',
    note: 'This removes the proposal so it can no longer execute.',
    details: [['Proposal', '#' + proposal.id]],
    instruction: wallet?.client.cancel(proposal.id),
    confirmDemo() {
      demo.proposal = null;
      feedback('Demo proposal cancelled.');
    },
  });
});

element('demo-skip').addEventListener('click', () => {
  if (wallet || !demo.proposal) return;
  demo.offset += Math.max(0, Number(demo.proposal.notBefore) - networkNow());
  render();
});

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

element('stake-action').addEventListener('change', () => {
  const kind = element('stake-action').value;
  element('stake-target-label').textContent = kind === 'delegate' ? 'Validator vote address' : 'Stake account ID';
  element('stake-target').value = '';
  element('stake-amount').required = kind !== 'deactivate';
  element('stake-amount').hidden = kind === 'deactivate';
  element('stake-amount-label').hidden = kind === 'deactivate';
});
element('operation').addEventListener('change', render);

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
      explorer.href = 'https://explorer.solana.com/tx/' + encodeURIComponent(broadcast) + '?cluster=devnet';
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
      try { await refresh(); } catch (error) { feedback(errorText(error), true); }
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

element('connect').addEventListener('click', async () => {
  if (!wallet) { settings.showModal(); return; }
  const { session, signClient } = wallet;
  try {
    await signClient.disconnect({ topic: session.topic, reason: { code: 6000, message: 'User disconnected' } });
    disconnect();
  } catch (error) {
    feedback(errorText(error), true);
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
    const connected = await connectWallet({
      projectId: element('project-id').value.trim(),
      rpc: element('rpc-url').value.trim(),
      programId: element('program-id').value.trim(),
    }, async (uri) => {
      pairingUri = uri;
      await toCanvas(element('qr'), uri, { width: 240, margin: 2 });
      element('pairing').hidden = false;
      feedback('Waiting for wallet approval…', false, 'pair-status');
    });
    wallet = connected;
    element('recipient').value = '';
    element('amount').value = '';
    connected.signClient.on('session_delete', ({ topic }) => {
      if (topic === wallet?.session.topic) disconnect();
    });
    settings.close();
    render();
    await refresh();
    feedback('Connected to Solana devnet.');
  } catch (error) {
    feedback(errorText(error), true, settings.open ? 'pair-status' : 'feedback');
  } finally {
    submitButton.disabled = false;
    pairingUri = '';
    element('pairing').hidden = true;
  }
});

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
    await refresh();
    feedback('Vault state refreshed from devnet.');
  } catch (error) {
    feedback(errorText(error), true);
  }
});

element('recipient').value = exampleRecipient;
element('amount').value = '2';
render();
setInterval(render, 1000);
