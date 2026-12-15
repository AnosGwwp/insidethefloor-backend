// Many token balances in one eth_call, through Multicall3: the same contract address on Ethereum, BNB Chain,
// Polygon, Arbitrum, Optimism, Base, Avalanche, Gnosis, Linea and most other EVM chains.
// We only build the call and read the reply here; the call itself is a plain eth_call to a public node.

export const MULTICALL3 = '0xcA11bde05977b3631167028862bE2a173976CA11';

const word = (n: bigint | number) => BigInt(n).toString(16).padStart(64, '0');
const addr = (a: string) => a.slice(2).toLowerCase().padStart(64, '0');

/** aggregate3([...]) asking each token for `owner`'s balance; a null token asks for the native coin (getEthBalance). */
export function balancesCall(owner: string, tokens: (string | null)[]): string {
  const n = tokens.length;
  const TUPLE = 32 * 3 + 32 + 64; // target, allowFailure, offset, length, 36 bytes of call data padded to 64
  let out = '0x82ad56cb' + word(0x20) + word(n);
  for (let i = 0; i < n; i++) out += word(n * 32 + i * TUPLE);
  for (const t of tokens) {
    const data = t === null ? '4d2301cc' + addr(owner) : '70a08231' + addr(owner); // getEthBalance(address) / balanceOf(address)
    out += addr(t ?? MULTICALL3) + word(1) + word(0x60) + word(36) + data.padEnd(128, '0');
  }
  return out;
}

/** The balances from aggregate3's reply, in call order; null for a call that failed or answered nonsense. */
export function readBalances(hex: string, count: number): (bigint | null)[] | null {
  if (!/^0x([0-9a-fA-F]{64})+$/.test(hex)) return null;
  const at = (byte: number) => {
    const s = hex.slice(2 + byte * 2, 2 + byte * 2 + 64);
    return s.length === 64 ? BigInt('0x' + s) : null;
  };
  const size = (hex.length - 2) / 2;
  const base = at(0);
  if (base === null || base + 32n > BigInt(size)) return null;
  const arr = Number(base);
  if (at(arr) !== BigInt(count)) return null;
  const items = arr + 32;
  const out: (bigint | null)[] = [];
  for (let i = 0; i < count; i++) {
    const rel = at(items + i * 32);
    if (rel === null || rel > BigInt(size)) return null;
    const tuple = items + Number(rel);
    const ok = at(tuple);
    const dataRel = at(tuple + 32);
    if (ok === null || dataRel === null || dataRel > BigInt(size)) return null;
    const len = at(tuple + Number(dataRel));
    if (len === null) return null;
    out.push(ok === 1n && len >= 32n ? at(tuple + Number(dataRel) + 32) : null);
  }
  return out;
}
