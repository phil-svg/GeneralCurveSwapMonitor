import { decodeParameters, encodeFunctionCall } from 'web3-eth-abi';
import { rpcRequest, toHex } from '../../shared/index.js';
import { PoolInfo } from './PoolDirectory.js';

/**
 * Calls a view function of a pool at a past block and returns its (single) result as a decimal string.
 * A call that cannot be made or reverts is logged and yields undefined;
 * callers let that flow into their arithmetic as NaN, which ends up as "no loss computed".
 */
export async function callPool(pool: PoolInfo, method: string, params: any[], blockNumber: number): Promise<string | undefined> {
  try {
    // Overloads are told apart by the number of arguments, as web3 does.
    const abi = pool.abi?.functions.find((fn) => fn.name === method && fn.inputs.length === params.length);
    if (!abi) throw new Error(`${method} with ${params.length} arguments is not part of the pool's ABI`);
    const data = encodeFunctionCall({ type: 'function', name: abi.name, inputs: abi.inputs } as any, params);
    const result = await rpcRequest<string>('eth_call', [{ to: pool.address, data }, toHex(blockNumber)]);
    const decoded = decodeParameters(abi.outputs.map((output) => output.type), result) as Record<string, any>;
    return String(decoded[0]);
  } catch (error) {
    console.log(`${error} | Contract: ${pool.address} | method: ${method} | params: ${params} | blockNumber: ${blockNumber}`);
    return undefined;
  }
}
