/**
 * Minimal typings for the untyped oracle devDependency `@liamcottle/meshcore.js` (tests only) — just the
 * surface tests/e2e/meshcorejs.test.ts uses. Shapes mirror its `Connection.on*Response` parsers.
 */
declare module '@liamcottle/meshcore.js' {
  export interface MeshCoreJsSelfInfo {
    type: number;
    publicKey: Uint8Array;
    name: string;
  }

  export interface MeshCoreJsContact {
    publicKey: Uint8Array;
    type: number;
    flags: number;
    outPathLen: number;
    advName: string;
  }

  export interface MeshCoreJsContactMessage {
    pubKeyPrefix: Uint8Array;
    pathLen: number;
    txtType: number;
    senderTimestamp: number;
    text: string;
    snr: number | null;
  }

  export interface MeshCoreJsSent {
    result: number;
    expectedAckCrc: number;
    estTimeout: number;
  }

  export class Connection {
    on<T = unknown>(event: string | number, cb: (data: T) => void): void;
    once<T = unknown>(event: string | number, cb: (data: T) => void): void;
    off<T = unknown>(event: string | number, cb: (data: T) => void): void;
    getSelfInfo(timeoutMillis?: number | null): Promise<MeshCoreJsSelfInfo>;
    getContacts(): Promise<MeshCoreJsContact[]>;
    syncNextMessage(): Promise<{ contactMessage?: MeshCoreJsContactMessage; channelMessage?: unknown } | null>;
    sendTextMessage(contactPublicKey: Uint8Array, text: string, type?: number): Promise<MeshCoreJsSent>;
  }

  export class TCPConnection extends Connection {
    constructor(host: string, port: number);
    connect(): Promise<void>;
    close(): void;
  }

  export const Constants: {
    SupportedCompanionProtocolVersion: number;
    ResponseCodes: Record<string, number>;
    PushCodes: Record<string, number>;
  };
}
