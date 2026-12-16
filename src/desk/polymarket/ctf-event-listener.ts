/**
 * Polygon CTF Event Listener & Deterministic ABI Log Decoder
 *
 * Preserves backwards-compatible `Resolution` event listening and adds
 * deterministic ABI topic/data decoding for Polygon CTF Exchange / Conditional
 * Tokens (`0x4D97DCd97eC945f40cF65F87097ACe5EA0476045`):
 *   - OrderFilled
 *   - PositionSplit
 *   - PositionsMerge
 *
 * Live RPC subscription via `process.env.ALCHEMY_POLYGON_RPC` is strictly
 * opt-in and offline-safe when the environment variable is absent.
 */

import { ethers } from 'ethers';
import { logger } from '../../shared/utils/logger';

export const POLYGON_CTF_CONTRACT_ADDRESS = '0x4D97DCd97eC945f40cF65F87097ACe5EA0476045';
export const POLYGON_CTF_EXCHANGE_ADDRESS = '0x4bFb41d5B3570DeFd03C39a9A4D8dE6Bd8B8982E';
export const POLYGON_NEGRISK_CTF_EXCHANGE_ADDRESS = '0xC5d563A36AE78145C45a50134d48A1215220f80a';

export const DEFAULT_CTF_EVENT_CONTRACTS: readonly string[] = Object.freeze([
  POLYGON_CTF_CONTRACT_ADDRESS,
  POLYGON_CTF_EXCHANGE_ADDRESS,
  POLYGON_NEGRISK_CTF_EXCHANGE_ADDRESS,
]);

export const CTF_EVENT_ABI = [
  'event Resolution(bytes32 indexed questionId, uint256 indexed nonce, uint256 indexed timestamp)',
  'event OrderFilled(bytes32 indexed orderHash, address indexed maker, address indexed taker, uint256 makerAssetId, uint256 takerAssetId, uint256 makerAmountFilled, uint256 takerAmountFilled, uint256 fee)',
  'event PositionSplit(address indexed stakeholder, address collateralToken, bytes32 indexed parentCollectionId, bytes32 indexed conditionId, uint256[] partition, uint256 amount)',
  'event PositionsMerge(address indexed stakeholder, address collateralToken, bytes32 indexed parentCollectionId, bytes32 indexed conditionId, uint256[] partition, uint256 amount)',
] as const;

const ctfInterface = new ethers.Interface(CTF_EVENT_ABI);

export const CTF_EVENT_TOPICS = Object.freeze({
  OrderFilled: ctfInterface.getEvent('OrderFilled')!.topicHash,
  PositionSplit: ctfInterface.getEvent('PositionSplit')!.topicHash,
  PositionsMerge: ctfInterface.getEvent('PositionsMerge')!.topicHash,
});

export interface RawEvmLog {
  topics: readonly string[];
  data: string;
  address?: string;
  blockNumber?: number;
  transactionHash?: string;
  logIndex?: number;
}

export interface DecodedOrderFilledEvent {
  eventName: 'OrderFilled';
  orderHash: string;
  maker: string;
  taker: string;
  makerAssetId: string;
  takerAssetId: string;
  makerAmountFilled: string;
  takerAmountFilled: string;
  fee: string;
  blockNumber?: number;
  transactionHash?: string;
}

export interface DecodedPositionSplitEvent {
  eventName: 'PositionSplit';
  stakeholder: string;
  collateralToken: string;
  parentCollectionId: string;
  conditionId: string;
  partition: string[];
  amount: string;
  blockNumber?: number;
  transactionHash?: string;
}

export interface DecodedPositionsMergeEvent {
  eventName: 'PositionsMerge';
  stakeholder: string;
  collateralToken: string;
  parentCollectionId: string;
  conditionId: string;
  partition: string[];
  amount: string;
  blockNumber?: number;
  transactionHash?: string;
}

export type DecodedCtfEvent =
  | DecodedOrderFilledEvent
  | DecodedPositionSplitEvent
  | DecodedPositionsMergeEvent;

/**
 * Pure synchronous ABI decoder for raw Polygon CTF logs.
 * Returns `null` if the log does not match `OrderFilled`, `PositionSplit`, or `PositionsMerge`.
 */
export function decodeCtfLog(rawLog: RawEvmLog): DecodedCtfEvent | null {
  if (!rawLog.topics || rawLog.topics.length === 0) return null;

  try {
    const parsed = ctfInterface.parseLog({
      topics: [...rawLog.topics],
      data: rawLog.data,
    });

    if (!parsed) return null;

    if (parsed.name === 'OrderFilled') {
      return {
        eventName: 'OrderFilled',
        orderHash: String(parsed.args.orderHash),
        maker: String(parsed.args.maker),
        taker: String(parsed.args.taker),
        makerAssetId: BigInt(parsed.args.makerAssetId).toString(),
        takerAssetId: BigInt(parsed.args.takerAssetId).toString(),
        makerAmountFilled: BigInt(parsed.args.makerAmountFilled).toString(),
        takerAmountFilled: BigInt(parsed.args.takerAmountFilled).toString(),
        fee: BigInt(parsed.args.fee).toString(),
        ...(rawLog.blockNumber !== undefined ? { blockNumber: rawLog.blockNumber } : {}),
        ...(rawLog.transactionHash !== undefined ? { transactionHash: rawLog.transactionHash } : {}),
      };
    }

    if (parsed.name === 'PositionSplit') {
      const partition = (parsed.args.partition as readonly bigint[]).map(v => BigInt(v).toString());
      return {
        eventName: 'PositionSplit',
        stakeholder: String(parsed.args.stakeholder),
        collateralToken: String(parsed.args.collateralToken),
        parentCollectionId: String(parsed.args.parentCollectionId),
        conditionId: String(parsed.args.conditionId),
        partition,
        amount: BigInt(parsed.args.amount).toString(),
        ...(rawLog.blockNumber !== undefined ? { blockNumber: rawLog.blockNumber } : {}),
        ...(rawLog.transactionHash !== undefined ? { transactionHash: rawLog.transactionHash } : {}),
      };
    }

    if (parsed.name === 'PositionsMerge') {
      const partition = (parsed.args.partition as readonly bigint[]).map(v => BigInt(v).toString());
      return {
        eventName: 'PositionsMerge',
        stakeholder: String(parsed.args.stakeholder),
        collateralToken: String(parsed.args.collateralToken),
        parentCollectionId: String(parsed.args.parentCollectionId),
        conditionId: String(parsed.args.conditionId),
        partition,
        amount: BigInt(parsed.args.amount).toString(),
        ...(rawLog.blockNumber !== undefined ? { blockNumber: rawLog.blockNumber } : {}),
        ...(rawLog.transactionHash !== undefined ? { transactionHash: rawLog.transactionHash } : {}),
      };
    }

    return null;
  } catch {
    return null;
  }
}

export class CtfEventListener {
  private readonly provider: ethers.Provider;
  private readonly contract: ethers.Contract;
  private readonly contractAddress: string | string[];

  constructor(
    provider: ethers.Provider,
    contractAddress: string | string[] = [...DEFAULT_CTF_EVENT_CONTRACTS],
  ) {
    this.provider = provider;
    this.contractAddress = contractAddress;
    const primaryAddress = Array.isArray(contractAddress)
      ? (contractAddress[0] ?? POLYGON_CTF_CONTRACT_ADDRESS)
      : contractAddress;
    this.contract = new ethers.Contract(primaryAddress, CTF_EVENT_ABI, this.provider);
  }

  /**
   * Create a live listener from `ALCHEMY_POLYGON_RPC` when configured.
   * Returns `null` (offline-safe no-op) when the env var is absent or blank.
   */
  public static fromEnv(
    contractAddress: string | string[] = [...DEFAULT_CTF_EVENT_CONTRACTS],
    env: Record<string, string | undefined> = process.env,
  ): CtfEventListener | null {
    const rpcUrl = env.ALCHEMY_POLYGON_RPC?.trim();
    if (!rpcUrl) {
      logger.info('[CTFEventListener] ALCHEMY_POLYGON_RPC unset — staying offline-safe');
      return null;
    }
    const provider = new ethers.JsonRpcProvider(rpcUrl);
    return new CtfEventListener(provider, contractAddress);
  }

  public listen(onResolution: (questionId: string, nonce: string) => void): void {
    this.contract.on('Resolution', (questionId: string, nonce: bigint, _timestamp: bigint) => {
      logger.info('[CTFEventListener] Resolution detected', { questionId, nonce: nonce.toString() });
      onResolution(questionId, nonce.toString());
    });
  }

  /**
   * Poll a block range for decoded `OrderFilled`, `PositionSplit`, and `PositionsMerge` events.
   */
  public async pollCtfEvents(fromBlock: number, toBlock: number): Promise<DecodedCtfEvent[]> {
    const logs = await this.provider.getLogs({
      address: this.contractAddress,
      fromBlock,
      toBlock,
      topics: [
        [
          CTF_EVENT_TOPICS.OrderFilled,
          CTF_EVENT_TOPICS.PositionSplit,
          CTF_EVENT_TOPICS.PositionsMerge,
        ],
      ],
    });

    const decoded: DecodedCtfEvent[] = [];
    for (const log of logs) {
      const evt = decodeCtfLog({
        topics: log.topics,
        data: log.data,
        address: log.address,
        blockNumber: log.blockNumber,
        transactionHash: log.transactionHash,
        logIndex: log.index,
      });
      if (evt) decoded.push(evt);
    }
    return decoded;
  }
}
