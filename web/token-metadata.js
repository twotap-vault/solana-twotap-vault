import { Buffer } from 'buffer';
import { PublicKey } from '@solana/web3.js';

const METADATA_PROGRAM = new PublicKey('metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s');
const USDC = { name: 'USDC', symbol: 'USDC', logo: new URL('./assets/usdc.png', import.meta.url).href };
const USDT = { name: 'Tether USD', symbol: 'USDT', logo: new URL('./assets/usdt.png', import.meta.url).href };
const issuerMetadata = new Map([
  ['4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU', USDC],
  ['EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', USDC],
  ['Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', USDT],
]);

export function verifiedTokenMetadata(mint) {
  return issuerMetadata.get(mint.toBase58());
}

export function metadataAddress(mint) {
  return PublicKey.findProgramAddressSync(
    [Buffer.from('metadata'), METADATA_PROGRAM.toBuffer(), mint.toBuffer()],
    METADATA_PROGRAM,
  )[0];
}

export function readTokenMetadata(account, mint) {
  const { data } = account || {};
  if (!data || !account.owner.equals(METADATA_PROGRAM) || data[0] !== 4
    || !data.subarray(33, 65).equals(mint.toBuffer())) return {};
  let offset = 65; // Key, update authority, and mint precede the Borsh strings.
  const readString = (maxBytes) => {
    const size = data.readUInt32LE(offset);
    offset += 4;
    if (size > maxBytes || offset + size > data.length) throw new Error('Invalid token metadata string.');
    const value = data.toString('utf8', offset, offset + size);
    offset += size;
    return value.replace(/[\p{Cc}\p{Cf}]/gu, '').trim();
  };
  try {
    return { name: readString(32), symbol: readString(10), uri: readString(200) };
  } catch {
    return {};
  }
}

function publicMetadataUrl(value) {
  if (typeof value !== 'string' || !value) return null;
  try {
    const url = new URL(value
      .replace(/^ipfs:\/\/(ipfs\/)?/, 'https://ipfs.io/ipfs/')
      .replace(/^ar:\/\//, 'https://arweave.net/'));
    const hostname = url.hostname.replace(/\.$/, '');
    if (url.protocol !== 'https:' || url.username || url.password || url.port
      || !hostname.includes('.') || /^[\d.]+$/.test(hostname)
      || hostname.endsWith('.localhost') || hostname.endsWith('.local')) return null;
    return url.href;
  } catch {
    return null;
  }
}

export async function tokenLogo(uri) {
  const url = publicMetadataUrl(uri);
  if (!url) return null;
  try {
    const response = await fetch(url, {
      credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error',
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok || !response.body) return null;
    const reader = response.body.getReader();
    const chunks = [];
    let bytes = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 128 * 1024) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
    const json = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return publicMetadataUrl(json?.image);
  } catch {
    return null;
  }
}
