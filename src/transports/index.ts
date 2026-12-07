/** Transports barrel (docs/M2-CONTRACTS.md §4). */
export { connectInProcess, InProcessTransport } from './inProcess.js';
export {
  DEFAULT_MAX_BUFFERED_BYTES,
  encodeClientSerialFrame,
  encodeRadioSerialFrame,
  listenTcp,
  RadioSerialDeframer,
  SERIAL_FRAME_IN,
  SERIAL_FRAME_OUT,
  SERIAL_HEADER_LENGTH,
} from './tcp.js';
export type {
  ClientConnection,
  ConnectionKind,
  FaultSettings,
  Faults,
  InProcessOptions,
  ListenHandle,
  ListenOptions,
  OnDropped,
  RadioLink,
  ReplyFault,
  TcpConnectionInfo,
  TcpListenOptions,
  TcpServerHandle,
  Transport,
  TransportState,
  WsConnectionInfo,
  WsFraming,
  WsListenOptions,
  WsServerHandle,
} from './types.js';
export { connectWsClient, listenWs, WS_CLOSE, type WsClientOptions, type WsClientTransport } from './ws.js';
