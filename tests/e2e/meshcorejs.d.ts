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

  export interface MeshCoreJsLoginSuccess {
    reserved: number;
    pubKeyPrefix: Uint8Array;
  }

  /** `getStatus` parses the 56-byte RepeaterStats itself (snake_case, firmware field names). */
  export interface MeshCoreJsRepeaterStats {
    batt_milli_volts: number;
    curr_tx_queue_len: number;
    noise_floor: number;
    last_rssi: number;
    n_packets_recv: number;
    n_packets_sent: number;
    total_air_time_secs: number;
    total_up_time_secs: number;
    n_sent_flood: number;
    n_sent_direct: number;
    n_recv_flood: number;
    n_recv_direct: number;
    err_events: number;
    last_snr: number;
    n_direct_dups: number;
    n_flood_dups: number;
    total_rx_air_time_secs: number | null;
    n_recv_errors: number | null;
  }

  export class Connection {
    on<T = unknown>(event: string | number, cb: (data: T) => void): void;
    once<T = unknown>(event: string | number, cb: (data: T) => void): void;
    off<T = unknown>(event: string | number, cb: (data: T) => void): void;
    getSelfInfo(timeoutMillis?: number | null): Promise<MeshCoreJsSelfInfo>;
    getContacts(): Promise<MeshCoreJsContact[]>;
    syncNextMessage(): Promise<{ contactMessage?: MeshCoreJsContactMessage; channelMessage?: unknown } | null>;
    sendTextMessage(contactPublicKey: Uint8Array, text: string, type?: number): Promise<MeshCoreJsSent>;
    /** Rejects with "timeout" after the radio's estimated timeout + `extraTimeoutMillis` (real timers). */
    login(contactPublicKey: Uint8Array, password: string, extraTimeoutMillis?: number): Promise<MeshCoreJsLoginSuccess>;
    getStatus(contactPublicKey: Uint8Array, extraTimeoutMillis?: number): Promise<MeshCoreJsRepeaterStats>;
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
