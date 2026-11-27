/** Transports barrel (docs/M2-CONTRACTS.md §4). */
export { connectInProcess, InProcessTransport } from './inProcess.js';
export {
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
  RadioLink,
  TcpConnectionInfo,
  TcpListenOptions,
  TcpServerHandle,
  Transport,
  TransportState,
} from './types.js';
